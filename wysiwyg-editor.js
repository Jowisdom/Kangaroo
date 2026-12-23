const fs = require('fs');
const crypto = require('crypto');
const { ipcRenderer } = require('electron');
const { Editor, Extension, Mark, Node: TiptapNode, mergeAttributes, getMarkRange, getRenderedAttributes, nodeInputRule, renderNestedMarkdownContent } = require('@tiptap/core');
const { StarterKit } = require('@tiptap/starter-kit');
const { GapCursor } = require('@tiptap/extension-gapcursor');
const { GapCursor: ProseMirrorGapCursor } = require('prosemirror-gapcursor');
const { Underline } = require('@tiptap/extension-underline');
const { Link } = require('@tiptap/extension-link');
const { Image } = require('@tiptap/extension-image');
const { TaskList, TaskItem } = require('@tiptap/extension-list');
const { Markdown } = require('@tiptap/markdown');
const katex = require('katex');
const { Plugin, Selection, TextSelection, NodeSelection } = require('@tiptap/pm/state');
const { Decoration, DecorationSet } = require('@tiptap/pm/view');
const { closeHistory } = require('@tiptap/pm/history');
const { Fragment, Slice } = require('@tiptap/pm/model');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const { createI18n, normalizeLanguage, DEFAULT_LANGUAGE } = require('./i18n');
const { createTableExtensions, tableEditorMethods, getTableState, canInsertTable } = require('./table-editor');
const { normalizeColor, highlightBackground, getColoredTextSegments } = require('./text-color');

const KangarooTextColor = Mark.create({
    name: 'textColor',
    addAttributes() { return { color: { default: null } }; },
    parseHTML() {
        return [{ tag: 'span[style]', getAttrs: element => {
            const color = element.style.color;
            const match = color.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i);
            const hex = match ? '#' + match.slice(1).map(n => Number(n).toString(16).padStart(2, '0')).join('') : color;
            const normalized = normalizeColor(hex);
            return normalized ? { color: normalized } : false;
        } }];
    },
    renderHTML({ mark }) {
        const color = normalizeColor(mark.attrs.color);
        return ['span', color ? { style: `color: ${color}` } : {}, 0];
    },
    renderMarkdown(node, helpers) {
        const color = normalizeColor(node.attrs?.color);
        return color ? `<span style="color: ${color}">${helpers.renderChildren(node)}</span>` : helpers.renderChildren(node);
    }
});

const KangarooTextHighlight = Mark.create({
    name: 'textHighlight',
    addAttributes() { return { color: { default: null } }; },
    parseHTML() {
        return [{ tag: 'mark[data-kangaroo-highlight]', getAttrs: element => {
            const color = normalizeColor(element.getAttribute('data-kangaroo-highlight'));
            return color ? { color } : false;
        } }];
    },
    renderHTML({ mark }) {
        const color = normalizeColor(mark.attrs.color);
        return ['mark', color ? { 'data-kangaroo-highlight': color, style: `background-color: ${highlightBackground(color)}; color: inherit` } : {}, 0];
    },
    renderMarkdown(node, helpers) {
        const color = normalizeColor(node.attrs?.color);
        return color ? `<mark data-kangaroo-highlight="${color}" style="background-color: ${highlightBackground(color)}; color: inherit">${helpers.renderChildren(node)}</mark>` : helpers.renderChildren(node);
    }
});

const EDITABLE_MARKDOWN_LINK_SERIALIZE_START = '\uE000KANGAROO_EDITABLE_LINK_START\uE001';
const EDITABLE_MARKDOWN_LINK_SERIALIZE_END = '\uE000KANGAROO_EDITABLE_LINK_END\uE001';

function isEscapedCharacter(text, index) {
    let slashCount = 0;
    for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor--) {
        slashCount += 1;
    }
    return slashCount % 2 === 1;
}

function readInlineMathTokenAt(text, index = 0) {
    const source = String(text || '');
    if (source.startsWith('\\(', index) && !isEscapedCharacter(source, index)) {
        const contentStart = index + 2;
        for (let cursor = contentStart; cursor < source.length - 1; cursor++) {
            if (source[cursor] === '\n') return null;
            if (source.startsWith('\\)', cursor) && !isEscapedCharacter(source, cursor)) {
                const latex = source.slice(contentStart, cursor);
                if (!latex.trim()) return null;
                return {
                    index,
                    raw: source.slice(index, cursor + 2),
                    latex,
                    delimiter: 'bracket'
                };
            }
        }
        return null;
    }

    if (
        source[index] !== '$'
        || source[index - 1] === '$'
        || source[index + 1] === '$'
        || isEscapedCharacter(source, index)
    ) {
        return null;
    }

    for (let cursor = index + 1; cursor < source.length; cursor++) {
        if (source[cursor] === '\n') return null;
        if (source[cursor] === '$' && !isEscapedCharacter(source, cursor)) {
            const latex = source.slice(index + 1, cursor);
            if (!latex.trim()) return null;
            return {
                index,
                raw: source.slice(index, cursor + 1),
                latex,
                delimiter: 'dollar'
            };
        }
    }

    return null;
}

function findNextInlineMathToken(text, startIndex = 0) {
    const source = String(text || '');
    for (let index = Math.max(0, startIndex); index < source.length; index++) {
        if (source[index] !== '$' && !source.startsWith('\\(', index)) continue;
        const token = readInlineMathTokenAt(source, index);
        if (token) return token;
    }
    return null;
}

function readBlockMathTokenAtStart(text) {
    const source = String(text || '');
    const bracketMatch = source.match(/^[ \t]*\\\[(?:[ \t]*\n)?([\s\S]*?)(?:\n?[ \t]*)\\\][ \t]*(?:\n|$)/);
    if (bracketMatch && String(bracketMatch[1] || '').trim()) {
        return {
            raw: bracketMatch[0],
            latex: String(bracketMatch[1] || '').trim(),
            delimiter: 'bracket'
        };
    }

    const dollarMatch = source.match(/^[ \t]*\$\$(?:[ \t]*\n)?([\s\S]*?)(?:\n?[ \t]*)\$\$[ \t]*(?:\n|$)/);
    if (dollarMatch && String(dollarMatch[1] || '').trim()) {
        return {
            raw: dollarMatch[0],
            latex: String(dollarMatch[1] || '').trim(),
            delimiter: 'dollar'
        };
    }

    return null;
}

function findBlockMathStart(text) {
    const match = String(text || '').match(/^[ \t]*(?:\\\[|\$\$)/m);
    return typeof match?.index === 'number' ? match.index : -1;
}

function serializeMathSource(latex, delimiter = 'bracket', displayMode = false) {
    const source = String(latex || '');
    if (displayMode) {
        return delimiter === 'dollar'
            ? `$$\n${source}\n$$`
            : `\\[\n${source}\n\\]`;
    }
    return delimiter === 'dollar' ? `$${source}$` : `\\(${source}\\)`;
}

function renderKatexIntoElement(element, latex, displayMode = false) {
    if (!element) return false;
    const source = String(latex || '');
    element.replaceChildren();
    element.classList.remove('kangaroo-math-error');
    try {
        katex.render(source, element, {
            displayMode,
            throwOnError: true,
            strict: 'ignore',
            trust: false,
            output: 'htmlAndMathml'
        });
        return true;
    } catch {
        element.classList.add('kangaroo-math-error');
        element.textContent = source || wt('空公式');
        return false;
    }
}

let activeMathEditor = null;

function positionMathEditor(popover, anchor) {
    if (!popover?.isConnected || !anchor?.isConnected) return;

    const viewportPadding = 12;
    const gap = 10;
    const anchorRect = anchor.getBoundingClientRect();
    const popoverRect = popover.getBoundingClientRect();
    const maxLeft = Math.max(viewportPadding, window.innerWidth - popoverRect.width - viewportPadding);
    const centeredLeft = anchorRect.left + (anchorRect.width - popoverRect.width) / 2;
    const left = Math.min(Math.max(centeredLeft, viewportPadding), maxLeft);
    const roomBelow = window.innerHeight - anchorRect.bottom - viewportPadding;
    const roomAbove = anchorRect.top - viewportPadding;
    let top = anchorRect.bottom + gap;

    if (roomBelow < popoverRect.height + gap && roomAbove > roomBelow) {
        top = anchorRect.top - popoverRect.height - gap;
    }

    const maxTop = Math.max(viewportPadding, window.innerHeight - popoverRect.height - viewportPadding);
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(Math.min(Math.max(top, viewportPadding), maxTop))}px`;
}

function openMathEditor({ anchor, latex, delimiter, displayMode, editor, onConfirm, onDelete }) {
    if (!anchor || !editor?.isEditable) return null;

    activeMathEditor?.close({ restoreFocus: false });

    const popover = document.createElement('div');
    popover.className = `kangaroo-math-editor${displayMode ? ' is-block' : ' is-inline'}`;
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-modal', 'false');
    popover.setAttribute('aria-label', wt('编辑公式'));

    const header = document.createElement('div');
    header.className = 'kangaroo-math-editor-header';

    const title = document.createElement('div');
    title.className = 'kangaroo-math-editor-title';
    title.textContent = displayMode ? wt('编辑块公式') : wt('编辑行内公式');

    const shortcut = document.createElement('div');
    shortcut.className = 'kangaroo-math-editor-shortcut';
    shortcut.textContent = displayMode ? wt('⌘/Ctrl + Enter 保存') : wt('Enter 保存');
    header.append(title, shortcut);

    const sourceLabel = document.createElement('label');
    sourceLabel.className = 'kangaroo-math-editor-label';
    sourceLabel.textContent = wt('LaTeX 源码');

    const textarea = document.createElement('textarea');
    textarea.className = 'kangaroo-math-editor-source';
    textarea.rows = displayMode ? 5 : 2;
    textarea.value = String(latex || '');
    textarea.spellcheck = false;
    textarea.autocomplete = 'off';
    textarea.setAttribute('aria-label', wt('LaTeX 源码'));
    sourceLabel.append(textarea);

    const formatRow = document.createElement('label');
    formatRow.className = 'kangaroo-math-editor-format';
    const formatText = document.createElement('span');
    formatText.textContent = wt('Markdown 定界符');
    const delimiterSelect = document.createElement('select');
    delimiterSelect.setAttribute('aria-label', wt('Markdown 定界符'));
    const bracketOption = document.createElement('option');
    bracketOption.value = 'bracket';
    bracketOption.textContent = displayMode ? '\\[ … \\]' : '\\( … \\)';
    const dollarOption = document.createElement('option');
    dollarOption.value = 'dollar';
    dollarOption.textContent = displayMode ? '$$ … $$' : '$ … $';
    delimiterSelect.append(bracketOption, dollarOption);
    delimiterSelect.value = delimiter === 'dollar' ? 'dollar' : 'bracket';
    formatRow.append(formatText, delimiterSelect);

    const previewLabel = document.createElement('div');
    previewLabel.className = 'kangaroo-math-editor-preview-label';
    previewLabel.textContent = wt('实时预览');
    const preview = document.createElement('div');
    preview.className = 'kangaroo-math-editor-preview';
    preview.setAttribute('aria-live', 'polite');
    const status = document.createElement('div');
    status.className = 'kangaroo-math-editor-status';
    status.setAttribute('aria-live', 'polite');

    const actions = document.createElement('div');
    actions.className = 'kangaroo-math-editor-actions';
    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'danger';
    deleteButton.textContent = wt('删除公式');
    deleteButton.hidden = typeof onDelete !== 'function';
    const actionSpacer = document.createElement('span');
    actionSpacer.className = 'kangaroo-math-editor-action-spacer';
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.textContent = wt('取消');
    const saveButton = document.createElement('button');
    saveButton.type = 'button';
    saveButton.className = 'primary';
    saveButton.textContent = wt('保存');
    actions.append(deleteButton, actionSpacer, cancelButton, saveButton);

    popover.append(header, sourceLabel, formatRow, previewLabel, preview, status, actions);
    document.body.appendChild(popover);
    anchor.classList.add('is-editing');

    let closed = false;
    let previewFrame = 0;
    let positionFrame = 0;

    const updatePreview = () => {
        previewFrame = 0;
        const source = textarea.value;
        preview.replaceChildren();
        preview.classList.remove('kangaroo-math-error');
        status.classList.remove('is-error');

        if (!source.trim()) {
            preview.textContent = wt('空公式');
            preview.classList.add('kangaroo-math-error');
            status.textContent = wt('公式不能为空');
            status.classList.add('is-error');
            saveButton.disabled = true;
            return;
        }

        if (!displayMode && /[\r\n]/.test(source)) {
            preview.textContent = source;
            preview.classList.add('kangaroo-math-error');
            status.textContent = wt('行内公式不能换行');
            status.classList.add('is-error');
            saveButton.disabled = true;
            return;
        }

        try {
            katex.render(source, preview, {
                displayMode,
                throwOnError: true,
                strict: 'ignore',
                trust: false,
                output: 'htmlAndMathml'
            });
            status.textContent = wt('公式语法正确');
            saveButton.disabled = false;
        } catch (error) {
            preview.textContent = source;
            preview.classList.add('kangaroo-math-error');
            status.textContent = String(error?.message || wt('公式语法有误'));
            status.classList.add('is-error');
            saveButton.disabled = true;
        }
    };

    const schedulePreview = () => {
        if (previewFrame) window.cancelAnimationFrame(previewFrame);
        previewFrame = window.requestAnimationFrame(updatePreview);
    };

    const schedulePosition = () => {
        if (positionFrame) return;
        positionFrame = window.requestAnimationFrame(() => {
            positionFrame = 0;
            positionMathEditor(popover, anchor);
        });
    };

    const cleanup = () => {
        if (previewFrame) window.cancelAnimationFrame(previewFrame);
        if (positionFrame) window.cancelAnimationFrame(positionFrame);
        textarea.removeEventListener('input', schedulePreview);
        textarea.removeEventListener('keydown', onKeydown);
        saveButton.removeEventListener('click', confirm);
        cancelButton.removeEventListener('click', cancel);
        deleteButton.removeEventListener('click', remove);
        document.removeEventListener('mousedown', onDocumentMouseDown, true);
        document.removeEventListener('scroll', schedulePosition, true);
        window.removeEventListener('resize', schedulePosition);
    };

    const close = ({ restoreFocus = true } = {}) => {
        if (closed) return;
        closed = true;
        cleanup();
        anchor.classList.remove('is-editing');
        popover.remove();
        if (activeMathEditor?.popover === popover) activeMathEditor = null;
        if (restoreFocus && editor?.isEditable) editor.view.focus();
    };

    const confirm = () => {
        updatePreview();
        if (saveButton.disabled) return;
        const committed = onConfirm?.({
            latex: textarea.value,
            delimiter: delimiterSelect.value === 'dollar' ? 'dollar' : 'bracket'
        });
        if (committed !== false) close();
    };

    const cancel = () => close();

    const remove = () => {
        const removed = onDelete?.();
        if (removed !== false) close();
    };

    function onKeydown(event) {
        if (event.key === 'Escape') {
            event.preventDefault();
            cancel();
            return;
        }
        const saveShortcut = displayMode
            ? event.key === 'Enter' && (event.metaKey || event.ctrlKey)
            : event.key === 'Enter';
        if (saveShortcut) {
            event.preventDefault();
            confirm();
        }
    }

    const onDocumentMouseDown = (event) => {
        if (!popover.contains(event.target) && !anchor.contains(event.target)) {
            close({ restoreFocus: false });
        }
    };

    textarea.addEventListener('input', schedulePreview);
    textarea.addEventListener('keydown', onKeydown);
    saveButton.addEventListener('click', confirm);
    cancelButton.addEventListener('click', cancel);
    deleteButton.addEventListener('click', remove);
    document.addEventListener('mousedown', onDocumentMouseDown, true);
    document.addEventListener('scroll', schedulePosition, true);
    window.addEventListener('resize', schedulePosition);

    activeMathEditor = { popover, anchor, close };
    updatePreview();
    positionMathEditor(popover, anchor);
    window.requestAnimationFrame(() => {
        textarea.focus();
        textarea.setSelectionRange(0, textarea.value.length);
    });
    return activeMathEditor;
}

function createMathNodeView({ node, getPos, editor }, displayMode = false) {
    let currentNode = node;
    const element = document.createElement(displayMode ? 'div' : 'span');
    element.contentEditable = 'false';
    element.dataset.kangarooMath = displayMode ? 'block' : 'inline';
    element.className = displayMode ? 'kangaroo-block-math' : 'kangaroo-inline-math';
    element.title = wt('双击编辑公式');

    const render = () => {
        element.dataset.latex = String(currentNode.attrs?.latex || '');
        element.dataset.delimiter = String(currentNode.attrs?.delimiter || 'bracket');
        renderKatexIntoElement(element, currentNode.attrs?.latex || '', displayMode);
    };
    render();

    element.addEventListener('dblclick', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!editor?.isEditable) return;
        openMathEditor({
            anchor: element,
            latex: currentNode.attrs?.latex,
            delimiter: currentNode.attrs?.delimiter,
            displayMode,
            editor,
            onConfirm: ({ latex: nextLatex, delimiter: nextDelimiter }) => {
                const pos = typeof getPos === 'function' ? getPos() : null;
                if (typeof pos !== 'number') return false;
                const targetNode = editor.state.doc.nodeAt(pos);
                if (!targetNode || targetNode.type !== currentNode.type) return false;
                if (
                    nextLatex === String(targetNode.attrs?.latex || '')
                    && nextDelimiter === String(targetNode.attrs?.delimiter || 'bracket')
                ) {
                    return true;
                }
                let tr = closeHistory(editor.state.tr).setNodeMarkup(pos, undefined, {
                    ...targetNode.attrs,
                    latex: nextLatex,
                    delimiter: nextDelimiter
                });
                tr = tr.setSelection(NodeSelection.create(tr.doc, pos));
                editor.view.dispatch(tr.scrollIntoView());
                return true;
            },
            onDelete: () => {
                const pos = typeof getPos === 'function' ? getPos() : null;
                if (typeof pos !== 'number') return false;
                const targetNode = editor.state.doc.nodeAt(pos);
                if (!targetNode || targetNode.type !== currentNode.type) return false;
                let tr = closeHistory(editor.state.tr).delete(pos, pos + targetNode.nodeSize);
                const selectionPos = Math.min(pos, tr.doc.content.size);
                tr = tr.setSelection(Selection.near(tr.doc.resolve(selectionPos), -1));
                editor.view.dispatch(tr.scrollIntoView());
                return true;
            }
        });
    });

    return {
        dom: element,
        update(nextNode) {
            if (nextNode.type !== currentNode.type) return false;
            currentNode = nextNode;
            render();
            return true;
        },
        selectNode() {
            element.classList.add('ProseMirror-selectednode', 'is-selected');
        },
        deselectNode() {
            element.classList.remove('ProseMirror-selectednode', 'is-selected');
        },
        destroy() {
            if (activeMathEditor?.anchor === element) {
                activeMathEditor.close({ restoreFocus: false });
            }
        }
    };
}

function getWysiwygI18n() {
    if (typeof window !== 'undefined' && window.__kangarooI18n) {
        return window.__kangarooI18n;
    }

    return createI18n(DEFAULT_LANGUAGE);
}

function wt(key, values = {}) {
    return getWysiwygI18n().t(key, values);
}

let pdfjsLib = null;
let pdfjsLibLoadPromise = null;

function resolvePdfJsResourceUrl(resourceDirectory, probeFile) {
    const candidates = [];
    if (typeof process !== 'undefined' && process.resourcesPath) {
        candidates.push(path.join(process.resourcesPath, `pdfjs-${resourceDirectory.replace(/_/g, '-')}`));
    }

    try {
        candidates.push(path.dirname(require.resolve(`pdfjs-dist/${resourceDirectory}/${probeFile}`)));
    } catch {
        // The packaged resource path above remains available in production.
    }

    for (const directory of candidates) {
        try {
            if (fs.existsSync(path.join(directory, probeFile))) {
                return pathToFileURL(`${directory}${path.sep}`).href;
            }
        } catch {
            // Try the next candidate.
        }
    }

    return '';
}

function resolvePdfJsWasmUrl() {
    return resolvePdfJsResourceUrl('wasm', 'jbig2.wasm');
}

function getPdfJsDocumentOptions(data) {
    const cMapUrl = resolvePdfJsResourceUrl('cmaps', 'GBK-EUC-H.bcmap');
    const standardFontDataUrl = resolvePdfJsResourceUrl('standard_fonts', 'LiberationSans-Regular.ttf');
    const wasmUrl = resolvePdfJsWasmUrl();
    return {
        data,
        isEvalSupported: false,
        disableFontFace: true,
        stopAtErrors: false,
        useWorkerFetch: false,
        // CJK PDFs can reference predefined encodings without embedding a CMap.
        ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
        ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
        ...(wasmUrl ? { wasmUrl } : {})
    };
}

function normalizePdfJsData(data) {
    if (!data) return null;

    try {
        if (data instanceof Uint8Array) {
            return Uint8Array.from(data);
        }
        if (data instanceof ArrayBuffer) {
            return new Uint8Array(data.slice(0));
        }
        if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        }
        return new Uint8Array(data);
    } catch {
        return null;
    }
}

async function getPdfjsLib() {
    if (pdfjsLib) {
        return pdfjsLib;
    }

    if (pdfjsLibLoadPromise) {
        return pdfjsLibLoadPromise;
    }

    pdfjsLibLoadPromise = (async () => {
        try {
            let pdfModulePath = '';
            let pdfWorkerPath = '';

            try {
                pdfModulePath = require.resolve('pdfjs-dist/legacy/build/pdf.mjs');
            } catch {
                pdfModulePath = require.resolve('pdfjs-dist/legacy/build/pdf.js');
            }

            try {
                pdfWorkerPath = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
            } catch {
                pdfWorkerPath = require.resolve('pdfjs-dist/legacy/build/pdf.worker.js');
            }

            const pdfModule = await import(pathToFileURL(pdfModulePath).href);
            pdfjsLib = pdfModule?.default || pdfModule;
            if (pdfjsLib?.GlobalWorkerOptions && pdfWorkerPath) {
                pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(pdfWorkerPath).href;
            }
            return pdfjsLib;
        } catch (error) {
            pdfjsLibLoadPromise = null;
            try {
                console.error('PDF.js 初始化失败:', error);
            } catch {
                // Ignore console failures during very early boot.
            }
            return null;
        }
    })();

    return pdfjsLibLoadPromise;
}

const pdfPreviewBitmapCache = new Map();
const pdfPreviewBitmapPromiseCache = new Map();
const PDF_PREVIEW_CACHE_VERSION = 3;
const PDF_PREVIEW_BITMAP_CACHE_LIMIT = 80;
const PDF_PREVIEW_DISK_CACHE_LIMIT = 300;
let pdfPreviewDiskCacheDir = '';
let pdfPreviewDiskCacheDirPromise = null;
let deferredMediaLoadObserver = null;

function getDeferredMediaLoadObserver() {
    if (typeof window === 'undefined' || typeof window.IntersectionObserver !== 'function') {
        return null;
    }

    if (!deferredMediaLoadObserver) {
        deferredMediaLoadObserver = new window.IntersectionObserver((entries) => {
            for (const entry of entries) {
                const element = entry.target;
                const isVisible = Boolean(entry.isIntersecting || entry.intersectionRatio > 0);
                element.__kangarooDeferredMediaVisible = isVisible;
                if (isVisible) {
                    runDeferredMediaLoad(element);
                }
            }
        }, {
            root: null,
            rootMargin: '900px 0px',
            threshold: 0.01
        });
    }

    return deferredMediaLoadObserver;
}

function runDeferredMediaLoad(element) {
    const load = element?.__kangarooDeferredMediaLoad;
    if (typeof load !== 'function') {
        return;
    }

    try {
        load();
    } catch (error) {
        window.setTimeout(() => {
            throw error;
        }, 0);
    }
}

function observeDeferredMediaLoad(element, load) {
    if (!element || typeof load !== 'function') {
        return;
    }

    element.__kangarooDeferredMediaLoad = load;
    const observer = getDeferredMediaLoadObserver();
    if (!observer) {
        element.__kangarooDeferredMediaVisible = true;
        window.requestAnimationFrame
            ? window.requestAnimationFrame(() => runDeferredMediaLoad(element))
            : window.setTimeout(() => runDeferredMediaLoad(element), 0);
        return;
    }

    observer.observe(element);
    if (element.__kangarooDeferredMediaVisible) {
        window.requestAnimationFrame(() => runDeferredMediaLoad(element));
    }
}

function unobserveDeferredMediaLoad(element) {
    if (!element) {
        return;
    }

    const observer = getDeferredMediaLoadObserver();
    observer?.unobserve?.(element);
    delete element.__kangarooDeferredMediaLoad;
    delete element.__kangarooDeferredMediaVisible;
}

function keepPdfEditorPreviewStable(pdfElement, pdfViewer, label = 'PDF', options = {}) {
    if (!pdfElement || !pdfViewer) return;
    const expectedSource = normalizePdfPreviewDataSource(options.source || '');
    const expectedIdentity = String(options.identity || '').trim();
    const preserveExisting = options.preserveExisting !== false
        && pdfElement.style.display !== 'none'
        && Boolean(pdfElement.getAttribute('src'))
        && (
            (expectedIdentity && pdfElement.dataset.kangarooPdfPreviewIdentity === expectedIdentity)
            || (!expectedIdentity && (!expectedSource || pdfElement.dataset.kangarooPdfPreviewSource === expectedSource))
        );
    if (preserveExisting) {
        pdfElement.alt = label || 'PDF';
        pdfViewer.removeAttribute('data-pdf-fallback');
        return;
    }
    pdfElement.removeAttribute('src');
    pdfElement.style.display = 'none';
    pdfElement.dataset.pdfPreviewSource = '';
    pdfElement.dataset.pdfPreviewKey = '';
    pdfElement.dataset.kangarooPdfPreviewSource = '';
    pdfElement.dataset.kangarooPdfPreviewIdentity = '';
    pdfViewer.style.aspectRatio = '1 / 1.4142';
    pdfViewer.setAttribute('data-pdf-fallback', label || 'PDF');
}

const MARKDOWN_IMAGE_INPUT_RULE = /(?:^|\s)(!\[(.+|:?)]\((\S+)(?:(?:\s+)["'](\S+)["'])?\))$/;

function cloneSerializableValue(value) {
    if (value == null) return null;

    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

function areSerializableValuesEqual(left, right) {
    if (left === right) return true;
    if (left == null || right == null) return left == null && right == null;

    try {
        return JSON.stringify(left) === JSON.stringify(right);
    } catch {
        return false;
    }
}

function markdownMayContainTaskItems(markdown) {
    return /(^|\n)\s*[-*+]\s+\[[ xX]\]\s+/.test(String(markdown || ''));
}

function cloneEditorDocumentJson(editor) {
    const liveDoc = editor?.state?.doc;
    return cloneSerializableValue(liveDoc?.toJSON?.() || editor?.getJSON?.());
}

function migrateInlineMediaNodesToBlockJson(documentJson) {
    const isMediaNode = (node) => ['image', 'kangarooAttachment', 'kangarooVideo', 'kangarooPdf'].includes(node?.type);
    const textblockTypes = new Set(['paragraph', 'heading', 'codeBlock']);

    const transformNode = (node) => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) {
            return node;
        }

        // Inline text marks cannot be children of a block container. Card
        // attributes (including ids, paths and dimensions) remain on the node.
        if (isMediaNode(node) && node.marks?.length) {
            const { marks, ...blockNode } = node;
            return blockNode;
        }

        const content = Array.isArray(node.content) ? node.content : null;
        if (!content?.length) {
            return node;
        }

        const transformedChildren = [];
        let didChange = false;
        for (const child of content) {
            const transformedChild = transformNode(child);
            if (Array.isArray(transformedChild)) {
                transformedChildren.push(...transformedChild);
                didChange = true;
                continue;
            }

            transformedChildren.push(transformedChild);
            if (transformedChild !== child) {
                didChange = true;
            }
        }

        if (['listItem', 'taskItem'].includes(node.type) && transformedChildren[0]?.type !== 'paragraph') {
            transformedChildren.unshift({ type: 'paragraph' });
            didChange = true;
        }

        if (!textblockTypes.has(String(node.type || ''))) {
            if (!didChange) {
                return node;
            }

            return {
                ...node,
                content: transformedChildren
            };
        }

        const nextNodes = [];
        let inlineBuffer = [];
        let didSplit = false;
        const cloneTextblockNode = (contentNodes) => {
            const nextNode = {
                ...node,
                content: contentNodes
            };

            if (nextNode.attrs && Object.prototype.hasOwnProperty.call(nextNode.attrs, 'id')) {
                const nextAttrs = { ...nextNode.attrs };
                delete nextAttrs.id;
                if (Object.keys(nextAttrs).length > 0) {
                    nextNode.attrs = nextAttrs;
                } else {
                    delete nextNode.attrs;
                }
            }

            return nextNode;
        };

        const flushInlineBuffer = () => {
            if (!inlineBuffer.length) {
                return;
            }

            nextNodes.push(cloneTextblockNode(inlineBuffer));
            inlineBuffer = [];
        };

        for (const child of transformedChildren) {
            if (isMediaNode(child)) {
                flushInlineBuffer();
                nextNodes.push(child);
                didSplit = true;
                didChange = true;
                continue;
            }

            inlineBuffer.push(child);
        }

        flushInlineBuffer();

        if (!didSplit && !didChange) {
            return node;
        }

        if (!didSplit) {
            return {
                ...node,
                content: transformedChildren
            };
        }

        return nextNodes;
    };

    return transformNode(documentJson);
}

const KangarooMarkdown = Markdown.extend({
    onBeforeCreate() {
        this.parent?.();
        const manager = this.editor.markdown;
        const parse = manager.parse.bind(manager);
        manager.parse = (...args) => migrateInlineMediaNodesToBlockJson(parse(...args));
        if (this.editor.options.content && typeof this.editor.options.content === 'object') {
            this.editor.options.content = migrateInlineMediaNodesToBlockJson(this.editor.options.content);
        }
    }
});

function mediaSliceFromJson(schema, sliceJson) {
    const migrated = migrateInlineMediaNodesToBlockJson(sliceJson);
    const content = Fragment.fromJSON(schema, migrated.content);
    const maxOpen = Slice.maxOpen(content);
    return new Slice(content,
        Math.min(migrated.openStart || 0, maxOpen.openStart),
        Math.min(migrated.openEnd || 0, maxOpen.openEnd));
}

function migrateLegacyLinkMarksToEditableMarkdownJson(documentJson) {
    const transformNode = (node) => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) {
            return node;
        }

        if (node.type === 'text' && typeof node.text === 'string' && Array.isArray(node.marks)) {
            const linkMarkIndex = node.marks.findIndex((mark) => mark?.type === 'link');
            if (linkMarkIndex >= 0) {
                const linkMark = node.marks[linkMarkIndex] || {};
                const href = String(linkMark.attrs?.href || '').trim();
                const title = linkMark.attrs?.title || null;
                const parsedSource = parseEditableMarkdownLinkSource(node.text);
                const nextMarks = node.marks.map((mark, index) => index === linkMarkIndex
                    ? {
                        ...mark,
                        attrs: {
                            ...(mark.attrs || {}),
                            href: parsedSource?.href || href,
                            title: parsedSource?.title || title
                        }
                    }
                    : mark);

                if (parsedSource) {
                    return {
                        ...node,
                        marks: nextMarks
                    };
                }

                if (!href || String(node.text || '').trim() === href) {
                    const plainMarks = node.marks.filter((_, index) => index !== linkMarkIndex);
                    const plainNode = { ...node };
                    if (plainMarks.length) {
                        plainNode.marks = plainMarks;
                    } else {
                        delete plainNode.marks;
                    }
                    return plainNode;
                }

                return {
                    ...node,
                    text: composeEditableMarkdownLinkSource(node.text, href, title),
                    marks: nextMarks
                };
            }
        }

        if (!Array.isArray(node.content)) {
            return node;
        }

        let didChange = false;
        const nextContent = node.content.map((child) => {
            const nextChild = transformNode(child);
            if (nextChild !== child) {
                didChange = true;
            }
            return nextChild;
        });

        return didChange ? { ...node, content: nextContent } : node;
    };

    return transformNode(documentJson);
}

function getEditorDocumentNodeFromJson(editor, documentJson) {
    if (!editor?.state?.schema || !documentJson) {
        return null;
    }

    try {
        return editor.state.schema.nodeFromJSON(documentJson);
    } catch {
        return null;
    }
}

function areEditorDocumentsEqual(editor, leftDocumentJson, rightDocumentJson) {
    if (leftDocumentJson === rightDocumentJson) return true;
    if (!leftDocumentJson || !rightDocumentJson) return !leftDocumentJson && !rightDocumentJson;

    const leftDoc = getEditorDocumentNodeFromJson(editor, leftDocumentJson);
    const rightDoc = getEditorDocumentNodeFromJson(editor, rightDocumentJson);
    if (leftDoc && rightDoc && typeof leftDoc.eq === 'function') {
        return leftDoc.eq(rightDoc);
    }

    return areSerializableValuesEqual(leftDocumentJson, rightDocumentJson);
}

function isLiveEditorDocumentEqualToJson(editor, documentJson) {
    const liveDoc = editor?.state?.doc;
    const targetDoc = getEditorDocumentNodeFromJson(editor, documentJson);
    if (liveDoc && targetDoc && typeof liveDoc.eq === 'function') {
        return liveDoc.eq(targetDoc);
    }

    return areEditorDocumentsEqual(editor, cloneEditorDocumentJson(editor), documentJson);
}

function captureEditorDocumentState(owner) {
    owner.currentDocumentDoc = owner.editor?.state?.doc || null;
    owner.currentDocumentJson = cloneEditorDocumentJson(owner.editor);
    return owner.currentDocumentJson;
}

function generateStableNodeId(prefix = 'node') {
    const rawId = typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    return `${prefix}-${rawId}`;
}

function setSelectionNearPosition(editor, position, bias = 1) {
    const state = editor?.state;
    const view = editor?.view;
    const doc = state?.doc;
    if (!state || !view || !doc || typeof position !== 'number' || !Number.isFinite(position)) {
        return false;
    }

    const targetPos = Math.max(0, Math.min(Math.floor(position), doc.content.size));

    try {
        const selection = Selection.near(doc.resolve(targetPos), bias);
        editor.chain().focus(undefined, {
            scrollIntoView: false
        }).command(({ tr }) => {
            tr.setSelection(selection);
            return true;
        }).run();
        return true;
    } catch {
        return false;
    }
}

function setTextSelectionNearPosition(editor, position, bias = 1) {
    const state = editor?.state;
    const view = editor?.view;
    const doc = state?.doc;
    if (!state || !view || !doc || typeof position !== 'number' || !Number.isFinite(position)) {
        return false;
    }

    const targetPos = Math.max(0, Math.min(Math.floor(position), doc.content.size));

    try {
        const selection = TextSelection.near(doc.resolve(targetPos), bias);
        editor.chain().focus(undefined, {
            scrollIntoView: false
        }).command(({ tr }) => {
            tr.setSelection(selection);
            return true;
        }).run();
        return true;
    } catch {
        return false;
    }
}

function getEdgeHitSideFromClientX(clientX, rect, options = {}) {
    if (!rect) return '';

    const minPadding = Number.isFinite(options.minPadding) ? options.minPadding : 18;
    const maxPadding = Number.isFinite(options.maxPadding) ? options.maxPadding : 40;
    const ratio = Number.isFinite(options.ratio) ? options.ratio : 0.16;
    const hitPadding = Math.max(
        minPadding,
        Math.min(maxPadding, Math.round(Math.max(rect.width, 1) * ratio))
    );
    const x = Number(clientX) || 0;

    if (x <= rect.left + hitPadding) {
        return 'before';
    }

    if (x >= rect.right - hitPadding) {
        return 'after';
    }

    if (x < rect.left) {
        return 'before';
    }

    if (x > rect.right) {
        return 'after';
    }

    return '';
}

function getAssetWhitespaceEdgeHitAtPoint(editor, clientX, clientY) {
    if (!editor?.view?.dom || !editor?.state?.doc) {
        return null;
    }

    const assetElements = Array.from(editor.view.dom.querySelectorAll([
        '[data-resize-container][data-node="image"]',
        '[data-kangaroo-attachment]',
        '[data-kangaroo-video]',
        '[data-kangaroo-pdf]'
    ].join(', ')));
    const x = Number(clientX) || 0;
    const y = Number(clientY) || 0;
    const yTolerance = 28;

    const hitCandidates = assetElements
        .map((element) => {
            const rect = element.getBoundingClientRect?.();
            if (!rect) return null;
            if (y < rect.top - yTolerance || y > rect.bottom + yTolerance) {
                return null;
            }
            if (x >= rect.left && x <= rect.right) {
                return { inside: true };
            }
            const gap = x < rect.left ? rect.left - x : x - rect.right;
            return { element, rect, gap };
        })
        .filter(Boolean);

    if (hitCandidates.some((entry) => entry.inside)) {
        return null;
    }

    const bestCandidate = hitCandidates
        .filter((entry) => entry.element)
        .sort((left, right) => left.gap - right.gap)[0];

    if (!bestCandidate?.element) {
        return null;
    }

    const nodeView = bestCandidate.element.__kangarooImageNodeView
        || bestCandidate.element.__kangarooAttachmentNodeView
        || bestCandidate.element.__kangarooVideoNodeView
        || bestCandidate.element.__kangarooPdfNodeView
        || null;
    if (!nodeView) {
        return null;
    }

    const node = nodeView.getNode?.() || null;
    const pos = typeof nodeView.getPos?.() === 'function' ? nodeView.getPos() : null;
    if (!node || typeof pos !== 'number' || !Number.isFinite(pos)) {
        return null;
    }

    const elementRect = bestCandidate.rect;
    const side = x < elementRect.left ? 'before' : 'after';
    return {
        node,
        pos,
        side
    };
}

function placeCursorNearBlockNode(editor, pos, node, side = 'before') {
    if (!editor || typeof pos !== 'number' || !Number.isFinite(pos) || !node?.nodeSize) {
        return false;
    }

    const docSize = editor.state?.doc?.content?.size ?? 0;
    const targetPos = side === 'after'
        ? Math.min(pos + node.nodeSize, docSize)
        : Math.max(0, pos);
    const bias = side === 'after' ? 1 : -1;

    if (setTextSelectionNearPosition(editor, targetPos, bias)) {
        return true;
    }

    const paragraphType = editor.state?.schema?.nodes?.paragraph;
    if (paragraphType) {
        try {
            const insertPos = side === 'after'
                ? Math.min(pos + node.nodeSize, docSize)
                : Math.max(0, pos);
            const tr = editor.state.tr.insert(insertPos, paragraphType.create());
            const selectionPos = Math.min(insertPos + 1, tr.doc.content.size);
            tr.setSelection(TextSelection.create(tr.doc, selectionPos));
            editor.view.dispatch(tr.scrollIntoView());
            return true;
        } catch {
            // fall through to gap cursor
        }
    }

    try {
        const $target = editor.state.doc.resolve(targetPos);
        let gapCursorPos = ProseMirrorGapCursor.valid($target)
            ? $target
            : ProseMirrorGapCursor.findFrom($target, side === 'after' ? 1 : -1, true);

        if (!gapCursorPos) {
            gapCursorPos = ProseMirrorGapCursor.findFrom($target, side === 'after' ? -1 : 1, true);
        }

        if (gapCursorPos) {
            editor.chain().focus(undefined, {
                scrollIntoView: false
            }).command(({ tr }) => {
                tr.setSelection(new ProseMirrorGapCursor(gapCursorPos));
                return true;
            }).run();
            return true;
        }
    } catch {
        // fall through to regular selection
    }

    return setSelectionNearPosition(editor, targetPos, bias);
}

function focusTaskBoundaryFromContext(editor, taskContext, preferAfter = false) {
    if (!editor || !taskContext?.node || typeof taskContext.pos !== 'number') {
        return false;
    }

    const boundaryPos = preferAfter
        ? Math.min(taskContext.pos + taskContext.node.nodeSize, editor.state.doc.content.size)
        : Math.max(0, taskContext.pos);
    const bias = preferAfter ? 1 : -1;
    return setSelectionNearPosition(editor, boundaryPos, bias);
}

function focusTaskBodyFromContext(editor, taskContext, preferEnd = false) {
    if (!editor || !taskContext?.node) {
        return false;
    }

    const firstTextblock = findFirstTextblockInNode(taskContext.node, taskContext.pos);
    if (!firstTextblock?.node) {
        return false;
    }

    const targetPos = preferEnd
        ? Math.min(firstTextblock.pos + firstTextblock.node.content.size + 1, editor.state.doc.content.size)
        : Math.min(firstTextblock.pos + 1, editor.state.doc.content.size);

    try {
        editor.chain().focus(undefined, {
            scrollIntoView: false
        }).setTextSelection(targetPos).run();
        return true;
    } catch {
        return false;
    }
}

function getTaskItemNodeByKindIndex(editor, kindIndex) {
    const targetIndex = Number(kindIndex);
    if (!editor?.state?.doc || !Number.isInteger(targetIndex) || targetIndex < 0) {
        return null;
    }

    let currentIndex = 0;
    let matched = null;
    editor.state.doc.descendants((node, pos) => {
        if (node?.type?.name !== 'taskItem') {
            return true;
        }

        if (currentIndex === targetIndex) {
            matched = { node, pos };
            return false;
        }

        currentIndex += 1;
        return true;
    });

    return matched;
}

function getTaskItemNodeByStableId(editor, stableId) {
    const targetId = String(stableId || '').trim();
    if (!editor?.state?.doc || !targetId) {
        return null;
    }

    let currentIndex = 0;
    let matched = null;
    let matchCount = 0;
    editor.state.doc.descendants((node, pos) => {
        if (node?.type?.name !== 'taskItem') {
            return true;
        }

        if (String(node.attrs?.id || '').trim() === targetId) {
            matchCount += 1;
            matched = { node, pos, kindIndex: currentIndex };
            if (matchCount > 1) {
                matched = null;
                return false;
            }
        }

        currentIndex += 1;
        return true;
    });

    return matchCount === 1 ? matched : null;
}

function findTodoItemForDeletion(editor, todo = {}) {
    const todoItems = typeof editor?.getTodoItems === 'function'
        ? editor.getTodoItems()
        : [];
    if (!Array.isArray(todoItems) || !todoItems.length) {
        return null;
    }

    const stableId = String(todo?.stableId || '').trim();
    if (stableId) {
        const stableIdMatch = todoItems.find((item) => String(item?.stableId || '').trim() === stableId);
        if (stableIdMatch) {
            return stableIdMatch;
        }
    }

    if (Number.isInteger(todo?.kindIndex)) {
        const kindIndexMatch = todoItems.find((item) => Number.isInteger(item?.kindIndex) && item.kindIndex === todo.kindIndex);
        if (kindIndexMatch) {
            return kindIndexMatch;
        }
    }

    if (Number.isInteger(todo?.lineNumber)) {
        const lineMatch = todoItems.find((item) => Number.isInteger(item?.lineNumber) && item.lineNumber === todo.lineNumber);
        if (lineMatch) {
            return lineMatch;
        }
    }

    const preferredText = String(todo?.todoText || todo?.text || '').trim();
    if (preferredText) {
        const textMatch = todoItems.find((item) => String(item?.text || '').trim() === preferredText);
        if (textMatch) {
            return textMatch;
        }
    }

    return todoItems[0] || null;
}

function deleteTodoItemFromEditor(editor, todo = {}) {
    const stableId = String(todo?.stableId || '').trim();
    const kindIndex = Number.isInteger(todo?.kindIndex) ? todo.kindIndex : null;
    const lineNumber = Number.isInteger(todo?.lineNumber) ? todo.lineNumber : null;

    let found = null;
    if (stableId && typeof getTaskItemNodeByStableId === 'function') {
        found = getTaskItemNodeByStableId(editor, stableId);
    }
    if (!found && Number.isInteger(kindIndex) && typeof getTaskItemNodeByKindIndex === 'function') {
        found = getTaskItemNodeByKindIndex(editor, kindIndex);
    }

    if (!found && Number.isInteger(lineNumber) && typeof editor?.state?.doc?.descendants === 'function') {
        let currentLine = 0;
        editor.state.doc.descendants((node, pos) => {
            if (node?.type?.name !== 'taskItem') {
                return true;
            }
            const firstTextblock = findFirstTextblockInNode(node, pos);
            const resolvedLine = firstTextblock?.pos && typeof editor.resolveLineFromPos === 'function'
                ? editor.resolveLineFromPos(firstTextblock.pos)
                : null;
            currentLine += 1;
            if (resolvedLine === lineNumber || currentLine === lineNumber) {
                found = { node, pos, kindIndex: currentLine - 1 };
                return false;
            }
            return true;
        });
    }

    if (!found?.node || typeof found.pos !== 'number' || !found.node.nodeSize) {
        return false;
    }

    const tr = editor.state.tr.delete(found.pos, found.pos + found.node.nodeSize).scrollIntoView();
    editor.view.dispatch(tr);
    return true;
}

function moveTodoItemWithinEditor(editor, sourceStableId, targetStableId, placeAfter = false) {
    const sourceId = String(sourceStableId || '').trim();
    const targetId = String(targetStableId || '').trim();
    if (!editor?.state?.doc || !editor?.state?.tr || !editor?.view || !sourceId || !targetId || sourceId === targetId) {
        return false;
    }

    const source = getTaskItemNodeByStableId(editor, sourceId);
    const target = getTaskItemNodeByStableId(editor, targetId);
    if (!source?.node || !target?.node || typeof source.pos !== 'number' || typeof target.pos !== 'number') {
        return false;
    }

    const sourceNode = source.node;
    const targetNode = target.node;
    const sourcePos = source.pos;
    const targetPos = target.pos;
    const sourceSize = sourceNode.nodeSize || 0;
    const targetSize = targetNode.nodeSize || 0;
    if (!sourceSize || !targetSize) {
        return false;
    }

    const tr = editor.state.tr;
    tr.delete(sourcePos, sourcePos + sourceSize);

    const adjustedTargetPos = sourcePos < targetPos
        ? targetPos - sourceSize
        : targetPos;
    const insertPos = placeAfter
        ? adjustedTargetPos + targetSize
        : adjustedTargetPos;

    tr.insert(insertPos, sourceNode);
    try {
        tr.setSelection(Selection.near(tr.doc.resolve(Math.min(insertPos + 1, tr.doc.content.size)), 1));
    } catch {
        // keep default selection when the inserted node cannot be resolved immediately
    }
    editor.view.dispatch(tr.scrollIntoView());
    return true;
}

function collectTaskTodoItemsFromEditorState(editor, options = {}) {
    const todos = [];
    const resolveLineFromPos = typeof options.resolveLineFromPos === 'function'
        ? options.resolveLineFromPos
        : null;

    if (!editor?.state?.doc) {
        return todos;
    }

    let kindIndex = 0;
    editor.state.doc.descendants((node, pos) => {
        if (node?.type?.name !== 'taskItem') {
            return true;
        }

        const textblockNode = getTaskItemPrimaryTextblock(node) || node;
        let textblockPos = pos;
        let foundOffset = null;
        node.forEach((child, childOffset) => {
            if (foundOffset != null) {
                return;
            }
            if (child === textblockNode) {
                foundOffset = childOffset;
            }
        });
        if (foundOffset != null) {
            textblockPos = pos + 1 + foundOffset;
        }
        const text = stripTaskCompletionTimestamp(String(textblockNode?.textContent || node.textContent || '').trim());
        todos.push({
            lineNumber: resolveLineFromPos ? resolveLineFromPos(textblockPos) || (kindIndex + 1) : (kindIndex + 1),
            checked: Boolean(node.attrs?.checked),
            completedAt: node.attrs?.checked ? (node.attrs?.completedAt || String(textblockNode?.textContent || '').match(TASK_COMPLETION_TIMESTAMP_REGEX)?.[1] || null) : null,
            text,
            textSegments: getColoredTextSegments(textblockNode.toJSON(), text),
            kindIndex,
            stableId: String(node.attrs?.id || '').trim() || null,
            calendar: node.attrs?.calendar || null,
            taskItemPos: pos
        });
        kindIndex += 1;
        return true;
    });

    return todos;
}

function getTaskItemPrimaryTextblock(node) {
    if (!node || typeof node.forEach !== 'function') return null;
    let result = null;
    node.forEach(child => { if (!result && child.isTextblock) result = child; });
    return result;
}

function startSystemAttachmentDrag(targetPath, options = {}) {
    const normalizedPath = String(targetPath || '').trim();
    if (!normalizedPath) {
        return false;
    }

    const dragPath = options.copyBeforeDrag
        ? createDuplicateAttachmentPathForDrag(normalizedPath) || normalizedPath
        : normalizedPath;

    if (!dragPath) {
        return false;
    }

    return window.__kangarooStartEditorFileDrag?.(dragPath) === true;
}

function startEditorNodeFileDrag(event, details = {}) {
    const sourcePath = String(details.sourcePath || '').trim();
    if (!sourcePath) {
        return false;
    }

    if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.dropEffect = 'move';
    }

    window.__kangarooPendingEditorNodeDrag = {
        documentPath: window.currentPath ? path.resolve(window.currentPath) : '',
        sourcePath: path.resolve(sourcePath),
        pos: typeof details.pos === 'number' ? details.pos : null,
        kind: details.kind || 'attachment',
        nodeJSON: details.nodeJSON || null
    };

    event?.preventDefault?.();
    event?.stopPropagation?.();
    event?.stopImmediatePropagation?.();

    const started = startSystemAttachmentDrag(sourcePath, {
        copyBeforeDrag: Boolean(details.copyBeforeDrag)
    });
    if (!started) {
        window.__kangarooPendingEditorNodeDrag = null;
    }
    return started;
}

function copyFileForDragSync(sourcePath, targetPath) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(sourcePath, targetPath);

    try {
        const sourceStat = fs.statSync(sourcePath);
        fs.chmodSync(targetPath, sourceStat.mode);
        fs.utimesSync(targetPath, sourceStat.atime, sourceStat.mtime);
    } catch {
        // ignore metadata preservation failures
    }
}

function copyPathForDragSync(sourcePath, targetPath) {
    const sourceStat = fs.statSync(sourcePath);

    if (sourceStat.isDirectory()) {
        fs.mkdirSync(targetPath, { recursive: true });
        for (const entryName of fs.readdirSync(sourcePath)) {
            const entrySourcePath = path.join(sourcePath, entryName);
            const entryTargetPath = path.join(targetPath, entryName);
            const entryStat = fs.lstatSync(entrySourcePath);
            if (entryStat.isSymbolicLink()) {
                continue;
            }
            if (entryStat.isDirectory()) {
                copyPathForDragSync(entrySourcePath, entryTargetPath);
                continue;
            }
            copyFileForDragSync(entrySourcePath, entryTargetPath);
        }
        return;
    }

    copyFileForDragSync(sourcePath, targetPath);
}

function createFinderStyleDuplicatePath(sourcePath) {
    const normalizedPath = path.resolve(String(sourcePath || '').trim());
    if (!normalizedPath || !fs.existsSync(normalizedPath)) {
        return '';
    }

    const sourceStat = fs.statSync(normalizedPath);
    const targetDir = path.dirname(normalizedPath);
    const sourceName = path.basename(normalizedPath);
    const parsed = path.parse(sourceName);
    const baseName = parsed.name || sourceName || '复制';
    const extension = sourceStat.isDirectory() ? '' : parsed.ext || '';

    let candidateName = `${baseName} copy${extension}`;
    let candidatePath = path.join(targetDir, candidateName);
    let counter = 2;

    while (fs.existsSync(candidatePath)) {
        candidateName = `${baseName} copy ${counter++}${extension}`;
        candidatePath = path.join(targetDir, candidateName);
    }

    return candidatePath;
}

function createDuplicateAttachmentPathForDrag(sourcePath) {
    const normalizedPath = path.resolve(String(sourcePath || '').trim());
    if (!normalizedPath || !fs.existsSync(normalizedPath)) {
        return '';
    }

    try {
        const targetPath = createFinderStyleDuplicatePath(normalizedPath);
        if (!targetPath) {
            return '';
        }
        copyPathForDragSync(normalizedPath, targetPath);
        return targetPath;
    } catch {
        return '';
    }
}

const KangarooLink = Link.extend({
    inclusive: false,
    addOptions() {
        return {
            ...this.parent?.(),
            openOnClick: false,
            resolveDisplayMeta: null
        };
    },
    parseMarkdown(token) {
        const source = String(token?.raw || '');
        const parsed = parseEditableMarkdownLinkSource(source);
        if (!parsed) {
            return {
                type: 'text',
                text: source || String(token?.text || token?.href || '')
            };
        }

        return {
            mark: 'link',
            content: [{ type: 'text', text: source }],
            attrs: {
                href: parsed.href,
                title: parsed.title || null
            }
        };
    },
    renderMarkdown(node, helpers) {
        return `${EDITABLE_MARKDOWN_LINK_SERIALIZE_START}${helpers.renderChildren(node)}${EDITABLE_MARKDOWN_LINK_SERIALIZE_END}`;
    },
    renderHTML({ HTMLAttributes }) {
        const href = String(HTMLAttributes?.href || '');
        const displayMeta = this.options.resolveDisplayMeta
            ? this.options.resolveDisplayMeta(href)
            : getLinkDisplayMeta(href);

        const classes = ['kangaroo-link'];
        if (displayMeta.kind) {
            classes.push(`kangaroo-link-${displayMeta.kind}`);
        }

        return ['a', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
            class: classes.join(' '),
            'data-link-kind': displayMeta.kind || 'link',
            'data-link-icon': displayMeta.icon || '↗',
            'data-link-badge': displayMeta.badge || wt('链接'),
            'data-kangaroo-path': displayMeta.absolutePath || '',
            title: HTMLAttributes?.title || displayMeta.title || href || ''
        }), 0];
    },
    addCommands() {
        return {
            insertKangarooLink: (label, href, options = {}) => ({ chain }) => {
                const displayLabel = String(label || '').trim();
                const targetHref = String(href || '').trim();
                const { insertTrailingParagraph = true } = options;

                if (!displayLabel || !targetHref) {
                    return false;
                }

                const markdownSource = composeEditableMarkdownLinkSource(
                    displayLabel,
                    targetHref,
                    options.title || null
                );

                const content = {
                    type: 'text',
                    text: markdownSource,
                    marks: [{
                        type: 'link',
                        attrs: {
                            href: targetHref,
                            title: options.title || null
                        }
                    }]
                };

                const commandChain = chain().focus(undefined, {
                    scrollIntoView: false
                }).insertContent(content);

                if (insertTrailingParagraph) {
                    commandChain.enter();
                }

                return commandChain.run();
            },
            insertAbsolutePathLink: (absolutePath, options = {}) => ({ commands }) => {
                const normalizedPath = String(absolutePath || '').trim();
                if (!normalizedPath) {
                    return false;
                }

                return commands.insertKangarooLink(normalizedPath, pathToFileURL(normalizedPath).href, options);
            }
        };
    }
});

// The picker edits the existing task schedule; its controls never become document text.
function openInlineTaskDatePicker(editor, taskId, anchor, triggerPos = null) {
    document.querySelector('.inline-task-calendar')?.dispatchEvent(new Event('dismiss'));
    const task = getTaskItemNodeByStableId(editor, taskId);
    if (!task) return;
    const old = task.node.attrs.calendar;
    const sourcePath = window.currentPath || null;
    let selected = old?.startDate || localTaskDate(new Date());
    let month = new Date(`${selected}T12:00:00`);
    const popup = document.createElement('div');
    popup.className = 'inline-task-calendar';
    popup.contentEditable = 'false';
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', wt('选择待办日期'));
    document.body.appendChild(popup);
    const rect = anchor;
    let closed = false;
    const close = () => { if (closed) return; closed = true; document.removeEventListener('pointerdown', outside, true); popup.remove(); };
    popup.addEventListener('dismiss', close, { once: true });
    const outside = event => { if (!popup.contains(event.target)) close(); };
    const choose = async date => {
        const found = getTaskItemNodeByStableId(editor, taskId);
        if (!found || window.editor?.editor !== editor || (window.currentPath || null) !== sourcePath) { close(); return; }
        if (triggerPos !== null) {
            const state = editor.state;
            const current = state.doc.textBetween(triggerPos, triggerPos + 1, '', '');
            if (current !== '@' || triggerPos <= found.pos || triggerPos >= found.pos + found.node.nodeSize) { close(); return; }
            editor.view.dispatch(state.tr.delete(triggerPos, triggerPos + 1));
        }
        close();
        try {
            if (typeof window.kangarooScheduleInlineTodo !== 'function') throw new Error(wt('无法安排待办'));
            await window.kangarooScheduleInlineTodo(taskId, date, editor, sourcePath);
        } catch (error) { window.alert(error.message || wt('无法保存待办安排')); }
    };
    const render = () => {
        popup.replaceChildren();
        const make = (label, fn, className = '') => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.className = className; b.addEventListener('click', fn); return b; };
        const header = document.createElement('div'); header.className = 'inline-task-calendar-header';
        const previous = make('‹', () => moveMonth(-1), 'month-nav');
        const next = make('›', () => moveMonth(1), 'month-nav');
        previous.setAttribute('aria-label', wt('上个月'));
        next.setAttribute('aria-label', wt('下个月'));
        header.append(previous, document.createTextNode(month.toLocaleDateString(getWysiwygI18n().language, { year: 'numeric', month: 'long' })), next);
        const shortcuts = document.createElement('div'); shortcuts.className = 'inline-task-calendar-shortcuts';
        const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
        shortcuts.append(make(wt('今天'), () => choose(localTaskDate(new Date()))), make(wt('明天'), () => choose(localTaskDate(tomorrow))));
        if (old && window.kangarooCanClearInlineTodo?.(sourcePath) !== false) shortcuts.append(make(wt('清除日期'), () => choose(null)));
        const grid = document.createElement('div'); grid.className = 'inline-task-calendar-grid';
        ['日', '一', '二', '三', '四', '五', '六'].forEach(day => { const label = document.createElement('span'); label.textContent = wt(day); grid.append(label); });
        const first = new Date(month.getFullYear(), month.getMonth(), 1, 12);
        for (let i = 0; i < first.getDay(); i++) grid.append(document.createElement('span'));
        const count = new Date(month.getFullYear(), month.getMonth() + 1, 0, 12).getDate();
        for (let day = 1; day <= count; day++) {
            const date = localTaskDate(new Date(month.getFullYear(), month.getMonth(), day, 12));
            const b = make(String(day), () => choose(date), date === selected ? 'selected' : ''); b.dataset.date = date; b.setAttribute('aria-label', date); grid.append(b);
        }
        popup.append(header, shortcuts, grid);
        const bounds = popup.getBoundingClientRect();
        popup.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - bounds.width - 8))}px`;
        const below = rect.bottom + 5;
        popup.style.top = `${Math.max(8, below + bounds.height <= window.innerHeight - 8 ? below : Math.min(rect.top - bounds.height - 5, window.innerHeight - bounds.height - 8))}px`;
        (popup.querySelector(`[data-date="${selected}"]`) || popup.querySelector('[data-date]'))?.focus();
    };
    function moveMonth(delta) {
        const last = new Date(month.getFullYear(), month.getMonth() + delta + 1, 0, 12);
        last.setDate(Math.min(Number(selected.slice(-2)), last.getDate()));
        month = last;
        selected = localTaskDate(month);
        render();
    }
    popup.addEventListener('keydown', event => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'PageUp' || event.key === 'PageDown') {
            event.preventDefault();
            moveMonth(event.key === 'PageUp' ? -1 : 1);
            return;
        }
        if (event.key === 'Escape') { event.preventDefault(); close(); editor.view.focus(); return; }
        const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
        if (!step) return;
        event.preventDefault();
        const d = new Date(`${selected}T12:00:00`); d.setDate(d.getDate() + step); selected = localTaskDate(d); month = d; render();
    });
    render();
    document.addEventListener('pointerdown', outside, true);
}
function localTaskDate(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
const KangarooTaskDateInput = Extension.create({
    name: 'kangarooTaskDateInput',
    addProseMirrorPlugins() {
        return [new Plugin({ props: {
            decorations: state => {
                const widgets = [];
                state.doc.descendants((node, pos) => {
                    if (node.type.name !== 'taskItem' || !node.attrs.calendar?.startDate) return true;
                    const first = findFirstTextblockInNode(node, pos);
                    if (!first) return true;
                    const schedule = node.attrs.calendar;
                    const label = `📅 ${schedule.startDate}${schedule.allDay ? (schedule.endDate !== schedule.startDate ? `–${schedule.endDate}` : '') : ` ${schedule.startTime}–${schedule.endDate !== schedule.startDate ? `${schedule.endDate} ` : ''}${schedule.endTime}`}`;
                    widgets.push(Decoration.widget(first.pos + first.node.nodeSize - 1, (view, getPos) => {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.className = 'inline-task-date';
                        button.contentEditable = 'false';
                        button.textContent = label;
                        button.setAttribute('aria-label', wt('修改待办日期'));
                        button.addEventListener('mousedown', event => event.preventDefault());
                        button.addEventListener('click', () => {
                            if (!this.editor.isEditable) return;
                            const position = getPos();
                            if (typeof position !== 'number') return;
                            const $position = view.state.doc.resolve(position);
                            for (let depth = $position.depth; depth > 0; depth--) {
                                const task = $position.node(depth);
                                if (task.type.name !== 'taskItem') continue;
                                const taskPos = $position.before(depth);
                                const anchor = button.getBoundingClientRect();
                                const id = task.attrs.id || `task-${crypto.randomUUID()}`;
                                if (!task.attrs.id) view.dispatch(view.state.tr.setNodeMarkup(taskPos, undefined, { ...task.attrs, id }));
                                openInlineTaskDatePicker(this.editor, id, anchor);
                                break;
                            }
                        });
                        return button;
                    }, { side: 1, key: `task-date:${pos}:${label}`, stopEvent: event => event.type !== 'keydown' }));
                    return true;
                });
                return DecorationSet.create(state.doc, widgets);
            },
            handleTextInput: (view, from, to, text) => {
            if (text !== '@' || from !== to || !view.state.selection.empty) return false;
            const context = findTaskItemSelectionContext(view.state);
            const first = context && findFirstTextblockInNode(context.node, context.pos);
            if (!first || view.state.selection.$from.parent !== first.node || view.state.selection.$from.parentOffset !== first.node.content.size) return false;
            const id = context.node.attrs.id || `task-${crypto.randomUUID()}`;
            const tr = view.state.tr.setNodeMarkup(context.pos, undefined, { ...context.node.attrs, id }).insertText('@', from, to);
            view.dispatch(tr);
            const coords = view.coordsAtPos(from + 1);
            openInlineTaskDatePicker(this.editor, id, coords, from);
            return true;
        } } })];
    }
});

const KangarooTaskItem = TaskItem.extend({
    addAttributes() {
        return {
            ...this.parent?.(),
            id: {
                default: null,
                keepOnSplit: false,
                parseHTML: (element) => String(element.getAttribute('data-kangaroo-id') || '').trim() || null,
                renderHTML: (attributes) => {
                    const id = String(attributes?.id || '').trim();
                    return id ? { 'data-kangaroo-id': id } : {};
                }
            },
            // Calendar data is part of the rich document, not visible task text.
            // It is deliberately not copied on split or exported as HTML.
            calendar: {
                default: null,
                keepOnSplit: false,
                rendered: false
            },
            calendarDiaryOwned: {
                default: false,
                keepOnSplit: false,
                rendered: false
            },
            completedAt: {
                default: null,
                keepOnSplit: false,
                rendered: false
            },
            headingLevel: {
                default: 0,
                keepOnSplit: true,
                parseHTML: (element) => clampNumber(Number(element.getAttribute('data-heading-level') || 0), 0, 6),
                renderHTML: (attributes) => {
                    const level = clampNumber(Number(attributes?.headingLevel || 0), 0, 6);
                    return level > 0 ? { 'data-heading-level': String(level) } : {};
                }
            }
        };
    },

    addKeyboardShortcuts() {
        const parentShortcuts = this.parent?.() || {};

        const moveTaskBoundary = (preferAfter = false) => {
            const { state } = this.editor;
            const { selection } = state;
            if (!selection?.empty) {
                return false;
            }

            const taskContext = findTaskItemSelectionContext(state, 'taskItem');
            if (!taskContext?.node) {
                return false;
            }

            const firstTextblock = findFirstTextblockInNode(taskContext.node, taskContext.pos);
            if (!firstTextblock?.node || selection.$from.parent !== firstTextblock.node) {
                return false;
            }

            if (!preferAfter && selection.$from.parentOffset > 0) {
                return false;
            }

            if (preferAfter && selection.$from.parentOffset < firstTextblock.node.content.size) {
                return false;
            }

            return focusTaskBoundaryFromContext(this.editor, taskContext, preferAfter);
        };

        return {
            ...parentShortcuts,
            ArrowLeft: () => moveTaskBoundary(false),
            Home: () => moveTaskBoundary(false),
            ArrowRight: () => moveTaskBoundary(true),
            End: () => moveTaskBoundary(true)
        };
    },

    addNodeView() {
        return ({ node, HTMLAttributes, getPos, editor }) => {
            const listItem = document.createElement('li');
            const checkboxWrapper = document.createElement('label');
            const checkboxStyler = document.createElement('span');
            const checkbox = document.createElement('input');
            const content = document.createElement('div');
            const applyTaskBodySelection = (preferEnd = false) => {
                if (typeof getPos !== 'function') {
                    return false;
                }

                const position = getPos();
                if (typeof position !== 'number') {
                    return false;
                }

                const currentNode = editor.state.doc.nodeAt(position);
                return focusTaskBodyFromContext(editor, {
                    pos: position,
                    node: currentNode
                }, preferEnd);
            };

            const applyTaskBoundarySelection = (preferAfter = false) => {
                if (typeof getPos !== 'function') {
                    return false;
                }

                const position = getPos();
                if (typeof position !== 'number') {
                    return false;
                }

                const currentNode = editor.state.doc.nodeAt(position);
                return focusTaskBoundaryFromContext(editor, {
                    pos: position,
                    node: currentNode
                }, preferAfter);
            };

            const insertTextIntoTask = (text) => {
                if (!text) {
                    return false;
                }
                const didFocus = applyTaskBodySelection(false);
                if (!didFocus) {
                    return false;
                }
                return editor.chain().focus(undefined, {
                    scrollIntoView: false
                }).insertContent(text).run();
            };

            const syncA11y = (currentNode) => {
                const checkboxLabel = this.options.a11y?.checkboxLabel?.(currentNode, checkbox.checked);
                checkbox.ariaLabel = checkboxLabel || `Task item checkbox for ${currentNode.textContent || 'empty task item'}`;
            };

            const applyAttributes = (element, attributes = {}) => {
                Object.entries(attributes).forEach(([key, value]) => {
                    if (value === null || value === undefined) {
                        element.removeAttribute(key);
                        return;
                    }
                    element.setAttribute(key, String(value));
                });
            };

            checkboxWrapper.contentEditable = 'false';
            checkbox.type = 'checkbox';
            checkbox.tabIndex = -1;
            checkboxWrapper.setAttribute('data-task-checkbox-wrapper', '');
            checkboxStyler.setAttribute('data-task-checkbox-styler', '');

            checkbox.addEventListener('mousedown', (event) => {
                event.preventDefault();
            });
            checkbox.addEventListener('click', () => {
                window.requestAnimationFrame(() => {
                    checkbox.blur();
                    applyTaskBoundarySelection(false);
                });
            });
            checkbox.addEventListener('keydown', (event) => {
                if (event.metaKey || event.ctrlKey || event.altKey) {
                    return;
                }

                if (event.key === 'ArrowLeft' || event.key === 'Home') {
                    event.preventDefault();
                    applyTaskBoundarySelection(false);
                    return;
                }

                if (event.key === 'ArrowRight' || event.key === 'End') {
                    event.preventDefault();
                    applyTaskBoundarySelection(true);
                    return;
                }

                if (event.key === ' ' || event.key === 'Spacebar') {
                    event.preventDefault();
                    insertTextIntoTask(' ');
                    return;
                }

                if (event.key.length === 1) {
                    event.preventDefault();
                    insertTextIntoTask(event.key);
                }
            });
            checkbox.addEventListener('change', (event) => {
                if (!editor.isEditable && !this.options.onReadOnlyChecked) {
                    checkbox.checked = !checkbox.checked;
                    return;
                }

                const { checked } = event.target;
                if (editor.isEditable && typeof getPos === 'function') {
                    editor.chain().focus(undefined, { scrollIntoView: false }).command(({ tr }) => {
                        const position = getPos();
                        if (typeof position !== 'number') {
                            return false;
                        }
                        const currentNode = tr.doc.nodeAt(position);
                        tr.setNodeMarkup(position, undefined, {
                            ...currentNode?.attrs,
                            checked,
                            completedAt: checked ? new Date().toISOString() : null
                        });
                        return true;
                    }).run();

                    const lineNumber = this.editor?.storage?.kangarooWysiwygInstance?.resolveLineFromPos?.(typeof getPos === 'function' ? getPos() : null) || null;
                    const handler = this.editor?.storage?.kangarooWysiwygInstance?.taskInteractionHandlers?.onCheckedChange;
                    if (typeof handler === 'function') {
                        handler(node, checked, { lineNumber });
                    }
                }

                if (!editor.isEditable && this.options.onReadOnlyChecked) {
                    if (!this.options.onReadOnlyChecked(node, checked)) {
                        checkbox.checked = !checkbox.checked;
                    }
                }

                window.requestAnimationFrame(() => {
                    checkbox.blur();
                    applyTaskBoundarySelection(false);
                });
            });

            checkboxWrapper.addEventListener('mousedown', (event) => {
                if (event.target === checkbox) {
                    return;
                }
                event.preventDefault();
                applyTaskBoundarySelection(false);
            });

            applyAttributes(listItem, this.options.HTMLAttributes);
            applyAttributes(listItem, HTMLAttributes);
            listItem.dataset.checked = String(node.attrs.checked);
            if (Number(node.attrs?.headingLevel || 0) > 0) {
                listItem.dataset.headingLevel = String(node.attrs.headingLevel);
                listItem.setAttribute('data-heading-level', String(node.attrs.headingLevel));
            } else {
                delete listItem.dataset.headingLevel;
                listItem.removeAttribute('data-heading-level');
            }
            checkbox.checked = Boolean(node.attrs.checked);
            syncA11y(node);

            checkboxWrapper.append(checkbox, checkboxStyler);
            listItem.append(checkboxWrapper, content);

            let previousRenderedKeys = new Set(Object.keys(HTMLAttributes || {}));

            return {
                dom: listItem,
                contentDOM: content,
                update: (updatedNode) => {
                    if (updatedNode.type !== this.type) {
                        return false;
                    }

                    listItem.dataset.checked = String(updatedNode.attrs.checked);
                    if (Number(updatedNode.attrs?.headingLevel || 0) > 0) {
                        listItem.dataset.headingLevel = String(updatedNode.attrs.headingLevel);
                        listItem.setAttribute('data-heading-level', String(updatedNode.attrs.headingLevel));
                    } else {
                        delete listItem.dataset.headingLevel;
                        listItem.removeAttribute('data-heading-level');
                    }
                    checkbox.checked = Boolean(updatedNode.attrs.checked);
                    syncA11y(updatedNode);

                    const extensionAttributes = editor.extensionManager.attributes;
                    const nextHTMLAttributes = getRenderedAttributes(updatedNode, extensionAttributes);
                    const staticAttrs = this.options.HTMLAttributes || {};
                    const nextKeys = new Set(Object.keys(nextHTMLAttributes));

                    previousRenderedKeys.forEach((key) => {
                        if (!nextKeys.has(key)) {
                            if (key in staticAttrs) {
                                listItem.setAttribute(key, String(staticAttrs[key]));
                            } else {
                                listItem.removeAttribute(key);
                            }
                        }
                    });

                    Object.entries(nextHTMLAttributes).forEach(([key, value]) => {
                        if (value === null || value === undefined) {
                            if (key in staticAttrs) {
                                listItem.setAttribute(key, String(staticAttrs[key]));
                            } else {
                                listItem.removeAttribute(key);
                            }
                            return;
                        }
                        listItem.setAttribute(key, String(value));
                    });

                    previousRenderedKeys = nextKeys;
                    return true;
                }
            };
        };
    },

    renderMarkdown(node, h, ctx) {
        const checkedChar = node.attrs?.checked ? 'x' : ' ';
        const prefix = `- [${checkedChar}] `;
        return renderNestedMarkdownContent(node, h, prefix, ctx);
    }
});

const KangarooHeadingKeyboardBehavior = Extension.create({
    name: 'kangarooHeadingKeyboardBehavior',
    priority: 1000,
    addKeyboardShortcuts() {
        return {
            Enter: () => {
                const { selection } = this.editor.state;
                if (!selection?.empty) {
                    return false;
                }

                const $from = selection.$from;
                const parent = $from?.parent;
                if (parent?.type?.name !== 'heading') {
                    return false;
                }

                for (let depth = $from.depth; depth >= 0; depth--) {
                    if ($from.node(depth)?.type?.name === 'taskItem') {
                        return false;
                    }
                }

                if ($from.parentOffset < parent.content.size) {
                    return false;
                }

                const paragraphType = this.editor.state.schema.nodes.paragraph;
                if (!paragraphType) {
                    return false;
                }

                const insertPos = $from.after($from.depth);
                const tr = this.editor.state.tr.insert(insertPos, paragraphType.create());
                const selectionPos = Math.min(insertPos + 1, tr.doc.content.size);
                tr.setSelection(Selection.near(tr.doc.resolve(selectionPos), 1));
                this.editor.view.dispatch(tr.scrollIntoView());
                return true;
            }
        };
    }
});

function insertParagraphAfterSelectedNode(editor, nodeTypeName) {
    const state = editor?.state;
    const view = editor?.view;
    const selection = state?.selection;
    if (!state || !view || selection?.node?.type?.name !== nodeTypeName) {
        return false;
    }

    const paragraphType = state.schema.nodes.paragraph;
    if (!paragraphType) {
        return false;
    }

    try {
        if (selection.$from?.depth > 0 && selection.$from.parent?.isTextblock) {
            const parent = selection.$from.parent;
            const parentStart = selection.$from.before(selection.$from.depth);
            const parentEnd = selection.$from.after(selection.$from.depth);
            const contentStart = parentStart + 1;
            const selectedEndOffset = Math.max(0, Math.min(selection.to - contentStart, parent.content.size));
            const beforeContent = parent.content.cut(0, selectedEndOffset);
            const afterContent = parent.content.cut(selectedEndOffset);
            const beforeParagraph = parent.type.create(parent.attrs, beforeContent, parent.marks);
            const replacementNodes = [beforeParagraph];

            if (afterContent.size > 0) {
                const afterParagraph = parent.type.create(parent.attrs, afterContent, parent.marks);
                replacementNodes.push(afterParagraph);
            } else {
                replacementNodes.push(paragraphType.create());
            }

            const tr = state.tr.replaceWith(parentStart, parentEnd, replacementNodes);
            const selectionPos = Math.min(parentStart + beforeParagraph.nodeSize + 1, tr.doc.content.size);
            tr.setSelection(TextSelection.create(tr.doc, selectionPos));
            view.dispatch(tr.scrollIntoView());
            return true;
        }

        const tr = state.tr.insert(selection.to, paragraphType.create());
        const selectionPos = Math.min(selection.to + 1, tr.doc.content.size);
        tr.setSelection(TextSelection.create(tr.doc, selectionPos));
        view.dispatch(tr.scrollIntoView());
        return true;
    } catch {
        return false;
    }
}

const KangarooInlineMath = TiptapNode.create({
    name: 'kangarooInlineMath',
    inline: true,
    group: 'inline',
    atom: true,
    selectable: true,
    defining: true,
    isolating: true,

    addAttributes() {
        return {
            latex: { default: '' },
            delimiter: { default: 'bracket' }
        };
    },

    parseHTML() {
        return [{
            tag: 'span[data-kangaroo-math="inline"]',
            getAttrs: (element) => ({
                latex: String(element.getAttribute('data-latex') || element.textContent || ''),
                delimiter: String(element.getAttribute('data-delimiter') || 'bracket')
            })
        }];
    },

    renderHTML({ HTMLAttributes }) {
        return ['span', mergeAttributes(HTMLAttributes, {
            class: 'kangaroo-inline-math',
            'data-kangaroo-math': 'inline',
            'data-latex': HTMLAttributes?.latex || '',
            'data-delimiter': HTMLAttributes?.delimiter || 'bracket'
        }), HTMLAttributes?.latex || ''];
    },

    renderText({ node }) {
        return serializeMathSource(node.attrs?.latex, node.attrs?.delimiter, false);
    },

    parseMarkdown(token) {
        return {
            type: 'kangarooInlineMath',
            attrs: {
                latex: String(token?.latex || ''),
                delimiter: String(token?.delimiter || 'bracket')
            }
        };
    },

    renderMarkdown(node) {
        return serializeMathSource(node.attrs?.latex, node.attrs?.delimiter, false);
    },

    markdownTokenizer: {
        name: 'kangarooInlineMath',
        level: 'inline',
        start: (src) => findNextInlineMathToken(src)?.index ?? -1,
        tokenize: (src, tokens = []) => {
            const previousToken = tokens[tokens.length - 1];
            const previousRaw = String(previousToken?.raw || previousToken?.text || '');
            if (src.startsWith('$') && previousRaw.endsWith('$')) return undefined;
            const token = readInlineMathTokenAt(src, 0);
            if (!token) return undefined;
            return {
                type: 'kangarooInlineMath',
                raw: token.raw,
                latex: token.latex,
                delimiter: token.delimiter
            };
        }
    },

    addCommands() {
        return {
            insertInlineMath: (latex, options = {}) => ({ commands }) => {
                const source = String(latex || '');
                if (!source.trim()) return false;
                return commands.insertContent({
                    type: this.name,
                    attrs: {
                        latex: source,
                        delimiter: options.delimiter === 'dollar' ? 'dollar' : 'bracket'
                    }
                });
            }
        };
    },

    addNodeView() {
        return (props) => createMathNodeView(props, false);
    }
});

const KangarooBlockMath = TiptapNode.create({
    name: 'kangarooBlockMath',
    group: 'block',
    atom: true,
    selectable: true,
    defining: true,
    isolating: true,

    addAttributes() {
        return {
            latex: { default: '' },
            delimiter: { default: 'bracket' }
        };
    },

    parseHTML() {
        return [{
            tag: 'div[data-kangaroo-math="block"]',
            getAttrs: (element) => ({
                latex: String(element.getAttribute('data-latex') || element.textContent || ''),
                delimiter: String(element.getAttribute('data-delimiter') || 'bracket')
            })
        }];
    },

    renderHTML({ HTMLAttributes }) {
        return ['div', mergeAttributes(HTMLAttributes, {
            class: 'kangaroo-block-math',
            'data-kangaroo-math': 'block',
            'data-latex': HTMLAttributes?.latex || '',
            'data-delimiter': HTMLAttributes?.delimiter || 'bracket'
        }), HTMLAttributes?.latex || ''];
    },

    renderText({ node }) {
        return serializeMathSource(node.attrs?.latex, node.attrs?.delimiter, true);
    },

    parseMarkdown(token) {
        return {
            type: 'kangarooBlockMath',
            attrs: {
                latex: String(token?.latex || ''),
                delimiter: String(token?.delimiter || 'bracket')
            }
        };
    },

    renderMarkdown(node) {
        return `${serializeMathSource(node.attrs?.latex, node.attrs?.delimiter, true)}\n`;
    },

    markdownTokenizer: {
        name: 'kangarooBlockMath',
        level: 'block',
        start: findBlockMathStart,
        tokenize: (src) => {
            const token = readBlockMathTokenAtStart(src);
            if (!token) return undefined;
            return {
                type: 'kangarooBlockMath',
                raw: token.raw,
                latex: token.latex,
                delimiter: token.delimiter
            };
        }
    },

    addCommands() {
        return {
            insertBlockMath: (latex, options = {}) => ({ commands }) => {
                const source = String(latex || '');
                if (!source.trim()) return false;
                return commands.insertContent({
                    type: this.name,
                    attrs: {
                        latex: source,
                        delimiter: options.delimiter === 'dollar' ? 'dollar' : 'bracket'
                    }
                });
            }
        };
    },

    addNodeView() {
        return (props) => createMathNodeView(props, true);
    },

    addKeyboardShortcuts() {
        return {
            Enter: () => insertParagraphAfterSelectedNode(this.editor, this.name)
        };
    }
});

const ResizableImage = Image.extend({
    inline() {
        return false;
    },
    group() {
        return 'block';
    },
    addOptions() {
        return {
            ...this.parent?.(),
            resolveSrc: null,
            resize: {
                enabled: true,
                directions: ['bottom-right'],
                minWidth: 80,
                minHeight: 80,
                alwaysPreserveAspectRatio: true
            }
        };
    },
    addAttributes() {
        return {
            ...this.parent?.(),
            id: {
                default: null
            }
        };
    },
    parseHTML() {
        const parentParseHTML = this.parent?.() || [];
        const getAttrsFromImageElement = (element) => {
            const image = element?.matches?.('img')
                ? element
                : element?.querySelector?.('img');
            if (!image) {
                return false;
            }

            const src = String(image.getAttribute('src') || '').trim();
            if (!src) {
                return false;
            }

            const width = parseFloat(image.getAttribute('width') || image.style?.width || '0');
            return {
                src,
                alt: String(image.getAttribute('alt') || '').trim() || 'image',
                title: String(image.getAttribute('title') || '').trim() || null,
                id: String(
                    element?.getAttribute?.('data-kangaroo-id')
                    || image.getAttribute('data-kangaroo-id')
                    || ''
                ).trim() || null,
                ...(width > 0 ? { width } : {})
            };
        };
        const wrappedParseHTML = [
            {
                tag: 'div[data-kangaroo-image-line], span[data-kangaroo-image-line]',
                getAttrs: getAttrsFromImageElement
            },
            {
                tag: 'figure[data-kangaroo-image-line]',
                getAttrs: getAttrsFromImageElement
            }
        ];

        return [
            ...wrappedParseHTML,
            ...(Array.isArray(parentParseHTML)
                ? parentParseHTML.map((entry) => ({
                    ...entry,
                    getAttrs: (element) => {
                        const parentAttrs = typeof entry.getAttrs === 'function' ? entry.getAttrs(element) : {};
                        if (parentAttrs === false) {
                            return false;
                        }
                        return {
                            ...(parentAttrs || {}),
                            id: String(element.getAttribute('data-kangaroo-id') || '').trim() || null
                        };
                    }
                }))
                : parentParseHTML)
        ];
    },
    atom: true,
    selectable: true,
    renderHTML({ HTMLAttributes }) {
        const resolvedSrc = this.options.resolveSrc
            ? this.options.resolveSrc(HTMLAttributes?.src)
            : HTMLAttributes?.src;
        let absolutePath = '';

        if (/^file:/i.test(String(resolvedSrc || ''))) {
            try {
                absolutePath = fileURLToPath(resolvedSrc);
            } catch {
                absolutePath = '';
            }
        }

        return ['div', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
            'data-kangaroo-image-line': '',
            'data-kangaroo-path': absolutePath,
            'data-kangaroo-id': HTMLAttributes?.id || ''
        }), ['span', { 'data-resize-wrapper': '' }, ['img', {
            src: resolvedSrc,
            'data-kangaroo-path': absolutePath,
            'data-kangaroo-id': HTMLAttributes?.id || ''
        }]]];
    },
    renderMarkdown(node) {
        const src = node.attrs?.src || '';
        const alt = node.attrs?.alt || '';
        const title = node.attrs?.title || '';
        const width = node.attrs?.width;

        if (width) {
            const attributes = [`src="${escapeHtmlAttribute(src)}"`];

            if (alt) attributes.push(`alt="${escapeHtmlAttribute(alt)}"`);
            if (title) attributes.push(`title="${escapeHtmlAttribute(title)}"`);
            if (width) attributes.push(`width="${escapeHtmlAttribute(String(width))}"`);

            return `<img ${attributes.join(' ')} />`;
        }

        return this.parent?.(node) || `![${alt}](${src})`;
    },
    addNodeView() {
        if (!this.options.resize || !this.options.resize.enabled || typeof document === 'undefined') {
            return null;
        }

        const { minWidth, minHeight, alwaysPreserveAspectRatio } = this.options.resize;

        return ({ node, getPos, HTMLAttributes, editor }) => {
            let currentNode = node;
            let isResizing = false;
            let startX = 0;
            let startY = 0;
            let startWidth = 0;
            let startHeight = 0;
            let aspectRatio = 1;

            const container = document.createElement('div');
            container.dataset.resizeContainer = '';
            container.dataset.node = this.name;
            container.dataset.kangarooImageLine = '';
            container.contentEditable = 'false';
            container.draggable = true;
            container.style.display = 'flex';
            container.style.alignItems = 'flex-start';

            const wrapper = document.createElement('span');
            wrapper.dataset.resizeWrapper = '';
            wrapper.contentEditable = 'false';
            wrapper.style.position = 'relative';
            wrapper.style.display = 'inline-block';
            wrapper.style.maxWidth = '100%';

            const el = document.createElement('img');
            el.contentEditable = 'false';
            const handle = document.createElement('div');
            handle.dataset.resizeHandle = 'bottom-right';
            handle.contentEditable = 'false';
            const selectSelf = () => {
                this.editor?.storage?.kangarooWysiwygInstance?.selectImageNode?.(nodeViewApi);
            };
            const deselectSelf = () => {
                setImageSelectionClasses(container, {});
            };
            const placeCursorNearSelf = (side = 'before') => {
                const pos = typeof getPos === 'function' ? getPos() : null;
                if (typeof pos !== 'number' || !Number.isFinite(pos)) {
                    return false;
                }

                this.editor?.storage?.kangarooWysiwygInstance?.clearCustomSelections?.();
                const targetPos = side === 'after'
                    ? Math.min(pos + currentNode.nodeSize, editor.state.doc.content.size)
                    : Math.max(1, pos);

                try {
                    editor.chain().focus(undefined, {
                        scrollIntoView: false
                    }).setTextSelection(targetPos).run();
                    return true;
                } catch {
                    const bias = side === 'after' ? 1 : -1;
                    return setSelectionNearPosition(editor, targetPos, bias);
                }
            };

            const applyNodeSelection = (preserveScroll = true) => {
                selectSelf();
                editor.commands.focus(undefined, {
                    scrollIntoView: !preserveScroll
                });
            };

            Object.entries(HTMLAttributes).forEach(([key, value]) => {
                if (value == null) return;
                if (key === 'width' || key === 'height' || key === 'src') return;
                el.setAttribute(key, value);
            });

            const syncImageSource = (src) => {
                const resolvedSrc = this.options.resolveSrc
                    ? this.options.resolveSrc(src)
                    : src;

                if (!resolvedSrc) return;

                el.loading = /^https?:\/\//i.test(resolvedSrc) ? 'lazy' : 'eager';
                el.referrerPolicy = 'no-referrer';
                el.setAttribute('src', resolvedSrc);
                el.src = resolvedSrc;
            };

            const syncNodeState = (updatedNode = currentNode) => {
                currentNode = updatedNode;
                syncImageSource(updatedNode.attrs?.src || HTMLAttributes.src);

                const width = Number(updatedNode.attrs?.width || 0);

                if (width > 0) {
                    el.style.width = `${width}px`;
                } else {
                    el.style.width = '';
                }

                if (width > 0) {
                    el.style.height = 'auto';
                } else {
                    el.style.height = '';
                }
            };

            const handleMouseMove = (event) => {
                if (!isResizing) return;

                const deltaX = event.clientX - startX;
                const deltaY = event.clientY - startY;
                let nextWidth = Math.max(minWidth, Math.round(startWidth + deltaX));
                let nextHeight = Math.max(1, Math.round(startHeight + deltaY));

                if (alwaysPreserveAspectRatio && aspectRatio > 0) {
                    nextHeight = Math.max(1, Math.round(nextWidth / aspectRatio));
                }

                el.style.width = `${nextWidth}px`;
                el.style.height = `${nextHeight}px`;
            };

            const handleMouseUp = () => {
                if (!isResizing) return;
                isResizing = false;
                document.removeEventListener('mousemove', handleMouseMove);
                document.removeEventListener('mouseup', handleMouseUp);

                const pos = getPos();
                if (typeof pos !== 'number') {
                    return;
                }

                const appliedWidth = Math.max(minWidth, Math.round(el.getBoundingClientRect().width));
                const scrollHost = this.editor?.storage?.kangarooWysiwygInstance?.host || editor.view.dom.parentElement || null;
                const previousScrollTop = scrollHost ? scrollHost.scrollTop : 0;
                const previousScrollLeft = scrollHost ? scrollHost.scrollLeft : 0;
                const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
                    ...currentNode.attrs,
                    width: appliedWidth,
                    height: null
                });
                editor.view.dispatch(tr);
                if (scrollHost) {
                    scrollHost.scrollTop = previousScrollTop;
                    scrollHost.scrollLeft = previousScrollLeft;
                }
                applyNodeSelection(true);
            };

            el.draggable = false;
            el.addEventListener('click', (event) => {
                if (event.button !== 0) return;
                if (this.editor?.storage?.kangarooWysiwygInstance?.shouldSuppressClickSelection?.()) {
                    return;
                }
                applyNodeSelection(true);
            });

            container.addEventListener('contextmenu', (event) => {
                const instance = this.editor?.storage?.kangarooWysiwygInstance || null;
                if (!instance) return;

                const info = nodeViewApi.getInfo();
                if (!info?.imagePath) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectImageNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.imageInteractionHandlers?.onContextMenu;
                if (typeof handler === 'function') {
                    handler(event, info);
                }
            }, true);

            container.addEventListener('dragstart', (event) => {
                const instance = this.editor?.storage?.kangarooWysiwygInstance || null;
                const info = {
                    pos: typeof getPos === 'function' ? getPos() : null,
                    node: currentNode,
                    nodeView: nodeViewApi,
                    element: container,
                    cardKind: 'image',
                    absolutePath: resolvePreviewLinkTarget(currentNode?.attrs?.src || '')?.value || '',
                    href: String(currentNode?.attrs?.src || '').trim(),
                    text: String(currentNode?.attrs?.alt || '') || 'image'
                };
                if (!instance || !info.absolutePath) {
                    return;
                }

                instance.selectImageNode(nodeViewApi, { preserveScroll: true });
                startEditorNodeFileDrag(event, {
                    sourcePath: info.absolutePath,
                    pos: info.pos,
                    kind: info.cardKind || 'image',
                    nodeJSON: typeof currentNode?.toJSON === 'function'
                        ? currentNode.toJSON()
                        : null
                });
            }, true);

            container.addEventListener('dragend', (event) => {
                if (window.__kangarooAttachmentSystemDragActive) return;
                window.__kangarooPendingEditorNodeDrag = null;
                window.__kangarooFinishAttachmentSystemDrag?.();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
            }, true);

            handle.addEventListener('mousedown', (event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                applyNodeSelection(true);

                const rect = el.getBoundingClientRect();
                startX = event.clientX;
                startY = event.clientY;
                startWidth = rect.width;
                startHeight = rect.height;
                aspectRatio = rect.height > 0 ? rect.width / rect.height : 1;
                isResizing = true;

                document.addEventListener('mousemove', handleMouseMove);
                document.addEventListener('mouseup', handleMouseUp);
            });

            wrapper.appendChild(el);
            wrapper.appendChild(handle);
            container.appendChild(wrapper);
            syncNodeState(currentNode);

            const nodeViewApi = {
                select: () => {
                    setImageSelectionClasses(container, { selected: true });
                },
                deselect: deselectSelf,
                reloadImageSource: () => {
                    const sourceSrc = String(currentNode?.attrs?.src || HTMLAttributes.src || '').trim();
                    const resolvedSrc = this.options.resolveSrc
                        ? this.options.resolveSrc(sourceSrc)
                        : sourceSrc;
                    if (!resolvedSrc) {
                        return false;
                    }

                    el.removeAttribute('src');
                    el.src = '';
                    window.requestAnimationFrame(() => {
                        el.setAttribute('src', resolvedSrc);
                        el.src = resolvedSrc;
                    });
                    return true;
                },
                getPos,
                getNode: () => currentNode,
                getDom: () => container,
                getImageElement: () => el,
                getSourceSrc: () => String(currentNode?.attrs?.src || HTMLAttributes.src || ''),
                getResolvedSrc: () => String(el.getAttribute('src') || ''),
                getInfo: () => {
                    const sourceSrc = String(currentNode?.attrs?.src || HTMLAttributes.src || '');
                    const resolvedSrc = String(el.getAttribute('src') || '');
                    const absolutePath = resolvePreviewLinkTarget(sourceSrc)?.value || resolvePreviewLinkTarget(resolvedSrc)?.value || '';
                    return {
                        pos: typeof getPos === 'function' ? getPos() : null,
                        node: currentNode,
                        nodeView: nodeViewApi,
                        element: container,
                        cardKind: 'image',
                        absolutePath,
                        imagePath: absolutePath,
                        sourceSrc,
                        resolvedSrc,
                        href: sourceSrc,
                        text: String(currentNode?.attrs?.alt || '') || 'image',
                        imageElement: el
                    };
                }
            };

            container.__kangarooImageNodeView = nodeViewApi;

            return {
                dom: container,
                update: (updatedNode) => {
                    if (updatedNode.type !== currentNode.type) {
                        return false;
                    }

                    syncNodeState(updatedNode);
                    return true;
                },
                selectNode: () => {
                    nodeViewApi.select();
                },
                deselectNode: () => {
                    nodeViewApi.deselect();
                },
                stopEvent: (event) => {
                    const target = getEventTargetElement(event?.target);
                    if (target === handle) {
                        return true;
                    }
                    return ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'].includes(event.type);
                },
                ignoreMutation: () => true,
                destroy: () => {
                    document.removeEventListener('mousemove', handleMouseMove);
                    document.removeEventListener('mouseup', handleMouseUp);
                    delete container.__kangarooImageNodeView;
                    if (this.editor?.storage?.kangarooWysiwygInstance?.selectedImageNodeView === nodeViewApi) {
                        this.editor.storage.kangarooWysiwygInstance.clearSelectedImageNode();
                    }
                }
            };
        };
    },
    addKeyboardShortcuts() {
        return {
            Backspace: () => {
                const instance = this.editor?.storage?.kangarooWysiwygInstance || null;
                if (instance?.selectedImageNodeView) {
                    return instance.deleteSelectedImageNode();
                }

                const { selection } = this.editor.state;
                if (selection?.node?.type?.name !== this.name) return false;
                return instance?.deleteSelectedImageNode?.() || this.editor.commands.deleteSelection();
            },
            Delete: () => {
                const instance = this.editor?.storage?.kangarooWysiwygInstance || null;
                if (instance?.selectedImageNodeView) {
                    return instance.deleteSelectedImageNode();
                }

                const { selection } = this.editor.state;
                if (selection?.node?.type?.name !== this.name) return false;
                return instance?.deleteSelectedImageNode?.() || this.editor.commands.deleteSelection();
            }
        };
    }
});

const KangarooImage = ResizableImage.extend({
    draggable: true,
    selectable: true,
    atom: true,
    defining: true,
    isolating: true,
    addCommands() {
        const parentCommands = this.parent?.() || {};
        return {
            ...parentCommands,
            insertKangarooImage: (src, options = {}) => ({ chain }) => {
                const targetSrc = String(src || '').trim();
                if (!targetSrc) {
                    return false;
                }

                const {
                    alt = 'image',
                    title = null,
                    width = null,
                    height = null,
                    insertTrailingParagraph = false,
                    updateSelection = true
                } = options;

                const attrs = {
                    src: targetSrc,
                    alt,
                    title
                };

                if (width) attrs.width = width;
                if (height) attrs.height = height;

                const commandChain = chain().insertContent({
                    type: this.name,
                    attrs
                }, {
                    updateSelection
                });

                if (insertTrailingParagraph) {
                    commandChain.enter();
                }

                return commandChain.run();
            }
        };
    },
    addInputRules() {
        return [
            nodeInputRule({
                find: MARKDOWN_IMAGE_INPUT_RULE,
                type: this.type,
                getAttributes: (match) => {
                    const [, , alt, src, title] = match;
                    return {
                        src: normalizeMarkdownUrlLike(src || ''),
                        alt: alt || 'image',
                        title: title || null
                    };
                }
            })
        ];
    }
});

const KangarooAttachment = TiptapNode.create({
    name: 'kangarooAttachment',
    group: 'block',
    atom: true,
    draggable: true,
    selectable: true,
    defining: true,
    isolating: true,

    addOptions() {
        return {
            resolveDisplayMeta: null
        };
    },

    addAttributes() {
        return {
            href: {
                default: ''
            },
            label: {
                default: ''
            },
            title: {
                default: null
            },
            identity: {
                default: null
            },
            id: {
                default: null
            },
            width: {
                default: 560
            }
        };
    },

    parseHTML() {
        return [
            {
                tag: 'div[data-kangaroo-attachment], span[data-kangaroo-attachment]',
                getAttrs: (element) => {
                    const href = String(element.getAttribute('data-href') || '').trim();
                    const label = String(element.getAttribute('data-label') || element.textContent || '').trim();
                    const rawTitle = String(element.getAttribute('title') || '').trim() || null;
                    const identity = parseAttachmentIdentityFromTitle(rawTitle);
                    const title = stripAttachmentIdentityFromTitle(rawTitle);
                    if (!href) {
                        return false;
                    }

                    return {
                        href,
                        label,
                        title,
                        identity,
                        id: String(element.getAttribute('data-kangaroo-id') || '').trim() || null
                    };
                }
            }
        ];
    },

    renderHTML({ HTMLAttributes }) {
        const href = String(HTMLAttributes?.href || '').trim();
        const label = getAttachmentDisplayLabel(href, HTMLAttributes?.label);
        const displayMeta = this.options.resolveDisplayMeta
            ? this.options.resolveDisplayMeta(href)
            : getLinkDisplayMeta(href);
        const normalizedHref = normalizeLinkHref(href).replace(/^\.?\//, '');
        if (normalizedHref.startsWith('attachments/') && isVideoAttachmentHref(normalizedHref)) {
            const sizeLabel = getFileCardSizeLabel(displayMeta, href);
            const sourceUrl = toPlayableMediaUrl(displayMeta.absolutePath || '');
            const hasPlayableSource = Boolean(sourceUrl);
            const iconName = getVscodeFileIconNameForPath(displayMeta, href);
            const iconInfo = getAttachmentIconInfo(displayMeta, href, iconName);

            return ['span', mergeAttributes(HTMLAttributes, {
                'data-kangaroo-attachment': '',
                'data-kangaroo-video': '',
                'data-href': href,
                'data-label': label,
                'data-kangaroo-id': HTMLAttributes?.id || '',
                'data-link-kind': displayMeta.kind || 'attachment-video',
                'data-kangaroo-path': displayMeta.absolutePath || '',
                title: label || displayMeta.badge || '',
                class: `kangaroo-video-card kangaroo-video-${displayMeta.kind || 'attachment-video'}`
            }),
                ['span', { class: 'kangaroo-video-shell', 'data-kangaroo-video-shell': '' },
                    ['span', { class: 'kangaroo-video-label-row', 'data-kangaroo-video-label-row': '' },
                        ['img', {
                            class: 'kangaroo-video-icon',
                            src: iconInfo.iconUrl,
                            alt: displayMeta.badge || label || 'video',
                            draggable: 'false',
                            'aria-hidden': 'true'
                        }],
                        ['span', { class: 'kangaroo-video-label', 'data-kangaroo-video-label': '' }, label],
                        ['span', { class: 'kangaroo-video-meta' }, sizeLabel || displayMeta.badge || wt('视频')]
                    ],
                    ['span', { class: 'kangaroo-video-player-shell', 'data-kangaroo-video-player-shell': '' },
                        ['video', {
                            class: 'kangaroo-video-player',
                            'data-kangaroo-video-player': '',
                            controls: 'controls',
                            preload: 'metadata',
                            playsinline: 'playsinline',
                            controlslist: 'nodownload noremoteplayback',
                            src: sourceUrl,
                            title: label || displayMeta.badge || ''
                        }],
                        ['span', {
                            class: 'kangaroo-video-player-fallback',
                            'aria-hidden': 'true',
                            'data-kangaroo-video-player-fallback': ''
                        }, hasPlayableSource ? '' : wt('视频无法预览')]
                    ]
                ]
            ];
        }
        const iconName = getVscodeFileIconNameForPath(displayMeta, href);
        const iconInfo = getAttachmentIconInfo(displayMeta, href, iconName);
        const sizeLabel = getFileCardSizeLabel(displayMeta, href);

        return ['div', mergeAttributes(HTMLAttributes, {
            'data-kangaroo-attachment': '',
            'data-href': href,
            'data-label': label,
            'data-kangaroo-id': HTMLAttributes?.id || '',
            'data-link-kind': displayMeta.kind || 'attachment-file',
            'data-kangaroo-path': displayMeta.absolutePath || '',
            title: label || displayMeta.badge || '',
            class: `kangaroo-file-card kangaroo-attachment-card kangaroo-attachment-${displayMeta.kind || 'attachment-file'}`
        }),
            ['span', { class: 'kangaroo-file-card-shell kangaroo-attachment-shell', 'data-kangaroo-attachment-shell': '' },
                ['span', { class: 'kangaroo-file-card-main kangaroo-attachment-header', 'data-kangaroo-attachment-header': '' },
                    ['span', { class: 'kangaroo-attachment-icon-shell' },
                        ['img', {
                            class: `kangaroo-file-card-hero kangaroo-attachment-icon${iconInfo.isTextual ? ' kangaroo-attachment-icon--textual' : ''}`,
                            src: iconInfo.iconUrl,
                            alt: displayMeta.badge || label || 'file',
                            draggable: 'false'
                        }]
                    ],
                    ['span', { class: 'kangaroo-file-card-copy' },
                        ['span', { class: 'kangaroo-file-card-title kangaroo-attachment-label' }, label],
                        ['span', { class: 'kangaroo-file-card-meta' }, getAttachmentCardMetaLabel(displayMeta, href, sizeLabel)]
                    ],
                    ['span', { class: 'kangaroo-file-card-badge kangaroo-attachment-badge', 'aria-hidden': 'true' }, displayMeta.badge || wt('文件')]
                ],
                ['span', { class: 'kangaroo-file-card-footer', 'data-kangaroo-attachment-footer': '' },
                    ['span', { class: 'kangaroo-file-card-footer-text', 'aria-hidden': 'true' }, ''],
                    ['button', { class: 'kangaroo-file-card-footer-action', type: 'button' }, `${wt('打开')} ↗`]
                ]
            ]
        ];
    },

    renderText({ node }) {
        return getAttachmentDisplayLabel(node.attrs?.href || '', node.attrs?.label || '');
    },

    renderMarkdown(node) {
        const href = serializeMarkdownHref(node.attrs?.href || '');
        const label = String(node.attrs?.label || '').trim() || decodeLinkLabelFromHref(href);
        const title = mergeAttachmentIdentityIntoTitle(node.attrs?.title || null, node.attrs?.identity || null);
        if (!href) return label;
        return title
            ? `[${escapeMarkdownLinkLabel(label)}](${href} "${escapeMarkdownTitle(title)}")`
            : `[${escapeMarkdownLinkLabel(label)}](${href})`;
    },

    addCommands() {
        return {
            insertAttachmentLink: (relativePath, options = {}) => ({ chain }) => {
                const normalizedRelativePath = normalizeLinkHref(relativePath);
                if (!normalizedRelativePath) {
                    return false;
                }

                const label = String(options.label || '').trim() || decodeLinkLabelFromHref(normalizedRelativePath);
                const title = options.title || null;
                const identity = options.identity || null;
                const id = options.id || generateStableNodeId('att');
                const { insertTrailingParagraph = true } = options;
                const commandChain = chain().focus(undefined, {
                    scrollIntoView: false
                }).insertContent({
                    type: this.name,
                    attrs: {
                        href: normalizedRelativePath,
                        label,
                        title,
                        identity,
                        id
                    }
                });

                if (insertTrailingParagraph) {
                    commandChain.enter();
                }

                return commandChain.run();
            }
        };
    },

    addNodeView() {
        return ({ node, getPos }) => {
            const container = document.createElement('div');
            container.dataset.kangarooAttachment = '';
            container.contentEditable = 'false';
            container.draggable = true;
            let suppressNextClickSelection = false;

            const shell = document.createElement('span');
            shell.className = 'kangaroo-file-card-shell kangaroo-attachment-shell';
            shell.dataset.kangarooAttachmentShell = '';
            shell.contentEditable = 'false';

            const header = document.createElement('span');
            header.className = 'kangaroo-file-card-main kangaroo-attachment-header';
            header.dataset.kangarooAttachmentHeader = '';
            header.contentEditable = 'false';

            const iconShell = document.createElement('span');
            iconShell.className = 'kangaroo-attachment-icon-shell';
            iconShell.contentEditable = 'false';

            const icon = document.createElement('img');
            icon.className = 'kangaroo-file-card-hero kangaroo-attachment-icon';
            icon.setAttribute('aria-hidden', 'true');
            icon.setAttribute('draggable', 'false');
            icon.contentEditable = 'false';
            icon.addEventListener('error', () => {
                if (icon.dataset.vscodeIconFallbackApplied === '1') {
                    return;
                }
                icon.dataset.vscodeIconFallbackApplied = '1';
                icon.src = getVscodeIconUrl(vscodeFileDefaultIconName);
            });

            const copy = document.createElement('span');
            copy.className = 'kangaroo-file-card-copy';
            copy.contentEditable = 'false';

            const label = document.createElement('span');
            label.className = 'kangaroo-file-card-title kangaroo-attachment-label';
            label.contentEditable = 'false';

            const meta = document.createElement('span');
            meta.className = 'kangaroo-file-card-meta';
            meta.contentEditable = 'false';

            const badge = document.createElement('span');
            badge.className = 'kangaroo-file-card-badge kangaroo-attachment-badge';
            badge.setAttribute('aria-hidden', 'true');
            badge.contentEditable = 'false';

            const footer = document.createElement('span');
            footer.className = 'kangaroo-file-card-footer';
            footer.dataset.kangarooAttachmentFooter = '';
            footer.contentEditable = 'false';

            const footerText = document.createElement('span');
            footerText.className = 'kangaroo-file-card-footer-text';
            footerText.setAttribute('aria-hidden', 'true');
            footerText.contentEditable = 'false';

            const footerAction = document.createElement('button');
            footerAction.className = 'kangaroo-file-card-footer-action';
            footerAction.type = 'button';
            footerAction.contentEditable = 'false';
            footerAction.textContent = `${wt('打开')} ↗`;
            const getFooterAction = () => footer.querySelector('.kangaroo-file-card-footer-action');

            const videoLabelRow = document.createElement('span');
            videoLabelRow.className = 'kangaroo-video-label-row';
            videoLabelRow.dataset.kangarooVideoLabelRow = '';
            videoLabelRow.contentEditable = 'false';

            const videoLabel = document.createElement('span');
            videoLabel.className = 'kangaroo-video-label';
            videoLabel.dataset.kangarooVideoLabel = '';
            videoLabel.contentEditable = 'false';

            const videoIcon = document.createElement('img');
            videoIcon.className = 'kangaroo-video-icon';
            videoIcon.setAttribute('aria-hidden', 'true');
            videoIcon.draggable = false;
            videoIcon.contentEditable = 'false';

            const videoMeta = document.createElement('span');
            videoMeta.className = 'kangaroo-video-meta';
            videoMeta.contentEditable = 'false';

            const videoPlayerShell = document.createElement('span');
            videoPlayerShell.className = 'kangaroo-video-player-shell';
            videoPlayerShell.dataset.kangarooVideoPlayerShell = '';
            videoPlayerShell.contentEditable = 'false';

            const videoPlayer = document.createElement('video');
            videoPlayer.className = 'kangaroo-video-player';
            videoPlayer.dataset.kangarooVideoPlayer = '';
            videoPlayer.controls = true;
            videoPlayer.preload = 'metadata';
            videoPlayer.playsInline = true;
            videoPlayer.setAttribute('controlslist', 'nodownload noremoteplayback');
            videoPlayer.contentEditable = 'false';

            const videoPlayerFallback = document.createElement('span');
            videoPlayerFallback.className = 'kangaroo-video-player-fallback';
            videoPlayerFallback.dataset.kangarooVideoPlayerFallback = '';
            videoPlayerFallback.setAttribute('aria-hidden', 'true');
            videoPlayerFallback.contentEditable = 'false';

            copy.appendChild(label);
            copy.appendChild(meta);
            iconShell.appendChild(icon);
            header.appendChild(iconShell);
            header.appendChild(copy);
            header.appendChild(badge);
            shell.appendChild(header);
            footer.appendChild(footerText);
            footer.appendChild(footerAction);
            shell.appendChild(footer);
            container.appendChild(shell);
            videoLabelRow.appendChild(videoIcon);
            videoLabelRow.appendChild(videoLabel);
            videoLabelRow.appendChild(videoMeta);
            videoPlayerShell.appendChild(videoPlayer);
            videoPlayerShell.appendChild(videoPlayerFallback);

            const openAttachment = (event) => {
                event?.preventDefault?.();
                event?.stopPropagation?.();
                event?.stopImmediatePropagation?.();
                const instance = getInstance();
                if (!instance) return;
                instance.selectAttachmentNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onOpen;
                if (typeof handler === 'function') {
                    handler(nodeViewApi.getInfo());
                }
            };

            const syncNodeState = (updatedNode = node) => {
                const href = String(updatedNode.attrs?.href || '').trim();
                const displayLabel = getAttachmentDisplayLabel(href, updatedNode.attrs?.label || '');
                const displayMeta = this.options.resolveDisplayMeta
                    ? this.options.resolveDisplayMeta(href)
                    : getLinkDisplayMeta(href);
                const fallbackAbsolutePath = resolvePreviewLinkTarget(href)?.value || '';
                const iconName = getVscodeFileIconNameForPath(displayMeta, href);
                const iconInfo = getAttachmentIconInfo(displayMeta, href, iconName);
                const sizeLabel = getFileCardSizeLabel(displayMeta, href, displayMeta.absolutePath || fallbackAbsolutePath || '');
                const normalizedHref = normalizeLinkHref(href).replace(/^\.?\//, '');
                const isVideoAttachment = normalizedHref.startsWith('attachments/') && isVideoAttachmentHref(normalizedHref);

                if (isVideoAttachment) {
                    container.className = `kangaroo-video-card kangaroo-video-${displayMeta.kind || 'attachment-video'}`;
                    container.dataset.kangarooVideo = '';
                    container.setAttribute('data-href', href);
                    container.setAttribute('data-label', displayLabel);
                    container.setAttribute('data-kangaroo-id', String(updatedNode.attrs?.id || ''));
                    container.setAttribute('data-link-kind', displayMeta.kind || 'attachment-video');
                    container.setAttribute('data-kangaroo-path', displayMeta.absolutePath || fallbackAbsolutePath || '');
                    container.setAttribute('title', displayLabel || displayMeta.badge || '');
                    shell.className = 'kangaroo-video-shell';
                    shell.dataset.kangarooVideoShell = '';
                    if (shell.firstChild !== videoLabelRow || shell.lastChild !== videoPlayerShell || shell.childNodes.length !== 2) {
                        shell.replaceChildren(videoLabelRow, videoPlayerShell);
                    }

                    const sourceUrl = toPlayableMediaUrl(displayMeta.absolutePath || fallbackAbsolutePath || '');
                    const hasSource = Boolean(sourceUrl);
                    videoIcon.src = iconInfo.iconUrl;
                    videoIcon.alt = displayMeta.badge || displayLabel || 'video';
                    videoLabel.textContent = displayLabel;
                    videoMeta.textContent = sizeLabel || displayMeta.badge || wt('视频');
                    videoPlayer.setAttribute('title', displayLabel || displayMeta.badge || '');
                    videoPlayerShell.dataset.kangarooVideoAvailable = hasSource ? '1' : '0';
                    videoPlayerShell.dataset.kangarooVideoMissing = hasSource ? '0' : '1';
                    videoPlayerFallback.textContent = hasSource ? '' : wt('视频无法预览');
                    if (hasSource) {
                        if (videoPlayer.dataset.kangarooVideoSrc !== sourceUrl) {
                            videoPlayer.dataset.kangarooVideoSrc = sourceUrl;
                            videoPlayer.src = sourceUrl;
                            try {
                                videoPlayer.load();
                            } catch {
                                // Native media errors are surfaced by the player.
                            }
                        }
                    } else if (videoPlayer.dataset.kangarooVideoSrc) {
                        delete videoPlayer.dataset.kangarooVideoSrc;
                        videoPlayer.removeAttribute('src');
                        try {
                            videoPlayer.load();
                        } catch {
                            // Ignore load failures.
                        }
                    }
                    return;
                }

                delete container.dataset.kangarooVideo;
                delete shell.dataset.kangarooVideoShell;
                shell.className = 'kangaroo-file-card-shell kangaroo-attachment-shell';
                if (shell.firstChild !== header || shell.lastChild !== footer || shell.childNodes.length !== 2) {
                    shell.replaceChildren(header, footer);
                }

                container.className = `kangaroo-file-card kangaroo-attachment-card kangaroo-attachment-${displayMeta.kind || 'attachment-file'}`;
                container.setAttribute('data-href', href);
                container.setAttribute('data-label', displayLabel);
                container.setAttribute('data-kangaroo-id', String(updatedNode.attrs?.id || ''));
                container.setAttribute('data-link-kind', displayMeta.kind || 'attachment-file');
                container.setAttribute('data-kangaroo-path', displayMeta.absolutePath || fallbackAbsolutePath || '');
                container.setAttribute('title', displayLabel || displayMeta.badge || '');

                icon.dataset.vscodeIconFallbackApplied = '';
                icon.classList.toggle('kangaroo-attachment-icon--textual', iconInfo.isTextual);
                icon.src = iconInfo.iconUrl;
                icon.alt = displayMeta.badge || displayLabel || 'file';
                label.textContent = displayLabel;
                meta.textContent = getAttachmentCardMetaLabel(displayMeta, href, sizeLabel);
                badge.textContent = displayMeta.badge || wt('文件');
                const currentFooterAction = getFooterAction();
                if (currentFooterAction) {
                    currentFooterAction.textContent = `${wt('打开')} ↗`;
                }
            };

            const placeCursorNearSelf = (side = 'before') => {
                const pos = typeof getPos === 'function' ? getPos() : null;
                if (typeof pos !== 'number' || !Number.isFinite(pos)) {
                    return false;
                }

                this.editor?.storage?.kangarooWysiwygInstance?.clearCustomSelections?.();
                return placeCursorNearBlockNode(this.editor, pos, node, side);
            };

            const handleCardEdgePointerDown = (event) => {
                if (event.button !== 0) return false;
                const instance = getInstance();
                if (!instance || instance.shouldSuppressClickSelection?.()) {
                    return false;
                }

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input') || target?.closest?.('[data-kangaroo-video-player]')) {
                    return false;
                }

                const side = getEdgeHitSideFromClientX(event.clientX, container.getBoundingClientRect());
                if (!side) {
                    return false;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                suppressNextClickSelection = true;
                window.setTimeout(() => {
                    suppressNextClickSelection = false;
                }, 0);
                return placeCursorNearSelf(side);
            };

            const nodeViewApi = {
                dom: container,
                update: (updatedNode) => {
                    if (updatedNode.type.name !== this.name) {
                        return false;
                    }
                    const attrsChanged = (
                        String(updatedNode.attrs?.href || '') !== String(node.attrs?.href || '')
                        || String(updatedNode.attrs?.label || '') !== String(node.attrs?.label || '')
                        || String(updatedNode.attrs?.title || '') !== String(node.attrs?.title || '')
                        || String(updatedNode.attrs?.identity || '') !== String(node.attrs?.identity || '')
                        || clampPdfPreviewWidth(updatedNode.attrs?.width) !== clampPdfPreviewWidth(node.attrs?.width)
                    );
                    node = updatedNode;
                    if (attrsChanged) {
                        syncNodeState(updatedNode);
                    }
                    return true;
                },
                selectNode: () => {
                    this.editor?.storage?.kangarooWysiwygInstance?.clearRenderedAssetSelectionClasses?.(container);
                    container.classList.add('ProseMirror-selectednode', 'is-selected');
                },
                deselectNode: () => {
                    container.classList.remove('ProseMirror-selectednode', 'is-selected');
                },
                getPos,
                getNode: () => node,
                getHref: () => String(node.attrs?.href || ''),
                getLabel: () => String(node.attrs?.label || ''),
                getDom: () => container,
                getInfo: () => {
                    const href = String(node.attrs?.href || '').trim();
                    const displayMeta = this.options.resolveDisplayMeta
                        ? this.options.resolveDisplayMeta(href)
                        : getLinkDisplayMeta(href);

                    return {
                        pos: typeof getPos === 'function' ? getPos() : null,
                        node,
                        nodeView: nodeViewApi,
                        element: container,
                        cardKind: container.matches?.('[data-kangaroo-video]') ? 'video' : 'attachment',
                        absolutePath: displayMeta.absolutePath || '',
                        href,
                        stableId: String(node.attrs?.id || '').trim() || null,
                        text: getAttachmentDisplayLabel(href, node.attrs?.label || ''),
                        displayMeta
                    };
                }
            };

            container.__kangarooAttachmentNodeView = nodeViewApi;
            syncNodeState(node);

            const getInstance = () => this.editor?.storage?.kangarooWysiwygInstance || null;

            const openVideo = (event) => {
                event?.preventDefault?.();
                event?.stopPropagation?.();
                event?.stopImmediatePropagation?.();
                const instance = getInstance();
                if (!instance) return;
                instance.selectVideoNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onOpen;
                if (typeof handler === 'function') {
                    handler(nodeViewApi.getInfo());
                }
            };

            container.addEventListener('click', (event) => {
                if (event.button !== 0) return;
                const instance = getInstance();
                if (!instance || instance.shouldSuppressClickSelection?.()) {
                    return;
                }

                if (suppressNextClickSelection) {
                    suppressNextClickSelection = false;
                    return;
                }

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    return;
                }
                if (target?.closest?.('[data-kangaroo-video-player]')) {
                    return;
                }
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    return;
                }

                if (target?.closest?.('.kangaroo-file-card-footer-action')) {
                    openAttachment(event);
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectAttachmentNode(nodeViewApi, { preserveScroll: true });
                instance.editor.commands.focus(undefined, {
                    scrollIntoView: false
                });
            }, true);

            container.addEventListener('dblclick', (event) => {
                const instance = getInstance();
                if (!instance) return;
                const target = getEventTargetElement(event.target);

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectAttachmentNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onOpen;
                if (typeof handler === 'function') {
                    handler(nodeViewApi.getInfo());
                }
            }, true);

            getFooterAction()?.addEventListener('click', openAttachment);

            container.addEventListener('contextmenu', (event) => {
                const instance = getInstance();
                if (!instance) return;
                const target = getEventTargetElement(event.target);
                if (target?.closest?.('[data-kangaroo-video-player]')) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectAttachmentNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onContextMenu;
                if (typeof handler === 'function') {
                    handler(event, nodeViewApi.getInfo());
                }
            }, true);

            container.addEventListener('dragstart', (event) => {
                const instance = getInstance();
                if (!instance) return;
                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input') || target?.closest?.('[data-kangaroo-video-player]')) {
                    event.preventDefault();
                    event.stopPropagation();
                    event.stopImmediatePropagation?.();
                    return;
                }

                const info = nodeViewApi.getInfo();
                const dragPath = info?.absolutePath || '';
                if (!dragPath) {
                    return;
                }

                instance.selectAttachmentNode(nodeViewApi, { preserveScroll: true });
                startEditorNodeFileDrag(event, {
                    sourcePath: dragPath,
                    pos: info.pos,
                    kind: info.cardKind || 'attachment',
                    nodeJSON: typeof info.node?.toJSON === 'function'
                        ? info.node.toJSON()
                        : null
                });
            }, true);

            container.addEventListener('dragend', (event) => {
                if (window.__kangarooAttachmentSystemDragActive) return;
                window.__kangarooPendingEditorNodeDrag = null;
                window.__kangarooFinishAttachmentSystemDrag?.();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
            }, true);

            return {
                ...nodeViewApi,
                stopEvent: (event) => {
                    if (container.classList.contains('is-inline-renaming')) {
                        return true;
                    }
                    if (isInlineRenameInputTarget(event?.target)) {
                        return true;
                    }
                    if (isVideoPlayerTarget(event?.target)) {
                        return true;
                    }
                    const target = getEventTargetElement(event?.target);
                    if (!target?.closest?.('[data-kangaroo-attachment]')) {
                        return false;
                    }
                    return ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'].includes(event.type);
                },
                destroy: () => {
                    delete container.__kangarooAttachmentNodeView;
                    if (this.editor?.storage?.kangarooWysiwygInstance?.selectedAttachmentNodeView === nodeViewApi) {
                        this.editor.storage.kangarooWysiwygInstance.clearSelectedAttachmentNode();
                    }
                }
            };
        };
    },

    addKeyboardShortcuts() {
        return {
            Backspace: () => {
                const { selection } = this.editor.state;
                if (selection?.node?.type?.name !== this.name) return false;
                return this.editor.commands.deleteSelection();
            },
            Delete: () => {
                const { selection } = this.editor.state;
                if (selection?.node?.type?.name !== this.name) return false;
                return this.editor.commands.deleteSelection();
            }
        };
    }
});

const KangarooVideo = TiptapNode.create({
    name: 'kangarooVideo',
    group: 'block',
    atom: true,
    draggable: true,
    selectable: true,
    defining: true,
    isolating: true,

    addOptions() {
        return {
            resolveSrc: null,
            resolveDisplayMeta: null
        };
    },

    addAttributes() {
        return {
            href: {
                default: ''
            },
            label: {
                default: ''
            },
            title: {
                default: null
            },
            identity: {
                default: null
            },
            id: {
                default: null
            },
            width: {
                default: 560
            }
        };
    },

    parseHTML() {
        return [
            {
                tag: 'div[data-kangaroo-video], span[data-kangaroo-video]',
                getAttrs: (element) => {
                    const href = String(element.getAttribute('data-href') || '').trim();
                    const label = String(element.getAttribute('data-label') || '').trim();
                    const rawTitle = String(element.getAttribute('title') || '').trim() || null;
                    const identity = parseAttachmentIdentityFromTitle(rawTitle);
                    const width = parsePdfWidthFromTitle(rawTitle, 560);
                    const title = stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(rawTitle));
                    if (!href) {
                        return false;
                    }

                    return {
                        href,
                        label,
                        title,
                        identity,
                        width,
                        id: String(element.getAttribute('data-kangaroo-id') || '').trim() || null
                    };
                }
            }
        ];
    },

    renderHTML({ HTMLAttributes }) {
        const href = String(HTMLAttributes?.href || '').trim();
        const label = getAttachmentDisplayLabel(href, HTMLAttributes?.label);
        const displayMeta = this.options.resolveDisplayMeta
            ? this.options.resolveDisplayMeta(href)
            : getLinkDisplayMeta(href);
        const sizeLabel = getFileCardSizeLabel(displayMeta, href);
        const sourceValue = this.options.resolveSrc
            ? this.options.resolveSrc(href)
            : (displayMeta.absolutePath || '');
        const sourceUrl = toPlayableMediaUrl(sourceValue);
        const hasPlayableSource = Boolean(sourceUrl);
        const iconName = getVscodeFileIconNameForPath(displayMeta, href);
        const iconInfo = getAttachmentIconInfo(displayMeta, href, iconName);

        return ['div', mergeAttributes(HTMLAttributes, {
            'data-kangaroo-video': '',
            'data-href': href,
            'data-label': label,
            'data-kangaroo-id': HTMLAttributes?.id || '',
            'data-link-kind': displayMeta.kind || 'attachment-video',
            'data-kangaroo-path': displayMeta.absolutePath || '',
            title: label || displayMeta.badge || '',
            class: `kangaroo-video-card kangaroo-video-${displayMeta.kind || 'attachment-video'}`
        }),
            ['span', { class: 'kangaroo-video-shell', 'data-kangaroo-video-shell': '' },
                ['span', { class: 'kangaroo-video-label-row', 'data-kangaroo-video-label-row': '' },
                    ['img', {
                        class: 'kangaroo-video-icon',
                        src: iconInfo.iconUrl,
                        alt: displayMeta.badge || label || 'video',
                        draggable: 'false',
                        'aria-hidden': 'true'
                    }],
                    ['span', { class: 'kangaroo-video-label', 'data-kangaroo-video-label': '' }, label],
                    ['span', { class: 'kangaroo-video-meta' }, sizeLabel || displayMeta.badge || wt('视频')]
                ],
                ['span', { class: 'kangaroo-video-player-shell', 'data-kangaroo-video-player-shell': '' },
                    ['video', {
                        class: 'kangaroo-video-player',
                        'data-kangaroo-video-player': '',
                        controls: 'controls',
                        preload: 'metadata',
                        playsinline: 'playsinline',
                        controlslist: 'nodownload noremoteplayback',
                        src: sourceUrl,
                        title: label || displayMeta.badge || ''
                    }],
                    ['span', {
                        class: 'kangaroo-video-player-fallback',
                        'aria-hidden': 'true',
                        'data-kangaroo-video-player-fallback': ''
                    }, hasPlayableSource ? '' : wt('视频无法预览')]
                ],
            ]
        ];
    },

    renderText({ node }) {
        return getAttachmentDisplayLabel(node.attrs?.href || '', node.attrs?.label || '');
    },

    renderMarkdown(node) {
        const href = serializeMarkdownHref(node.attrs?.href || '');
        const label = String(node.attrs?.label || '').trim() || decodeLinkLabelFromHref(href);
        const title = mergeAttachmentIdentityIntoTitle(node.attrs?.title || null, node.attrs?.identity || null);
        if (!href) return label;
        return title
            ? `[${escapeMarkdownLinkLabel(label)}](${href} "${escapeMarkdownTitle(title)}")`
            : `[${escapeMarkdownLinkLabel(label)}](${href})`;
    },

    addCommands() {
        return {
            insertVideoAttachment: (relativePath, options = {}) => ({ chain }) => {
                const normalizedRelativePath = normalizeLinkHref(relativePath);
                if (!normalizedRelativePath) {
                    return false;
                }

                const label = String(options.label || '').trim() || decodeLinkLabelFromHref(normalizedRelativePath);
                const title = options.title || null;
                const identity = options.identity || null;
                const id = options.id || generateStableNodeId('video');
                const { insertTrailingParagraph = true } = options;

                const commandChain = chain().focus(undefined, {
                    scrollIntoView: false
                }).insertContent({
                    type: this.name,
                    attrs: {
                        href: normalizedRelativePath,
                        label,
                        title,
                        identity,
                        id
                    }
                });

                if (insertTrailingParagraph) {
                    commandChain.enter();
                }

                return commandChain.run();
            }
        };
    },

    addNodeView() {
        return ({ node, getPos }) => {
            const container = document.createElement('div');
            container.dataset.kangarooVideo = '';
            container.contentEditable = 'false';
            container.draggable = true;
            let suppressNextClickSelection = false;

            const shell = document.createElement('span');
            shell.className = 'kangaroo-video-shell';
            shell.dataset.kangarooVideoShell = '';
            shell.contentEditable = 'false';

            const labelRow = document.createElement('span');
            labelRow.className = 'kangaroo-video-label-row';
            labelRow.dataset.kangarooVideoLabelRow = '';
            labelRow.contentEditable = 'false';

            const label = document.createElement('span');
            label.className = 'kangaroo-video-label';
            label.dataset.kangarooVideoLabel = '';
            label.contentEditable = 'false';

            const icon = document.createElement('img');
            icon.className = 'kangaroo-video-icon';
            icon.setAttribute('aria-hidden', 'true');
            icon.draggable = false;
            icon.contentEditable = 'false';

            const meta = document.createElement('span');
            meta.className = 'kangaroo-video-meta';
            meta.contentEditable = 'false';

            const playerShell = document.createElement('span');
            playerShell.className = 'kangaroo-video-player-shell';
            playerShell.dataset.kangarooVideoPlayerShell = '';
            playerShell.contentEditable = 'false';

            const player = document.createElement('video');
            player.className = 'kangaroo-video-player';
            player.dataset.kangarooVideoPlayer = '';
            player.controls = true;
            player.preload = 'metadata';
            player.playsInline = true;
            player.setAttribute('controlslist', 'nodownload noremoteplayback');
            player.contentEditable = 'false';

            const playerFallback = document.createElement('span');
            playerFallback.className = 'kangaroo-video-player-fallback';
            playerFallback.setAttribute('aria-hidden', 'true');
            playerFallback.contentEditable = 'false';

            labelRow.appendChild(icon);
            labelRow.appendChild(label);
            labelRow.appendChild(meta);
            shell.appendChild(labelRow);
            playerShell.appendChild(player);
            playerShell.appendChild(playerFallback);
            shell.appendChild(playerShell);
            container.appendChild(shell);

            const syncNodeState = (updatedNode = node) => {
                const href = String(updatedNode.attrs?.href || '').trim();
                const displayLabel = getAttachmentDisplayLabel(href, updatedNode.attrs?.label || '');
                const displayMeta = this.options.resolveDisplayMeta
                    ? this.options.resolveDisplayMeta(href)
                    : getLinkDisplayMeta(href);
                const iconName = getVscodeFileIconNameForPath(displayMeta, href);
                const iconInfo = getAttachmentIconInfo(displayMeta, href, iconName);
                const fallbackAbsolutePath = resolvePreviewLinkTarget(href)?.value || '';
                const sourceValue = this.options.resolveSrc
                    ? this.options.resolveSrc(href)
                    : (displayMeta.absolutePath || fallbackAbsolutePath || '');
                const sourceUrl = toPlayableMediaUrl(sourceValue);

                const isInlineRenaming = container.classList.contains('is-inline-renaming');
                container.className = `kangaroo-video-card kangaroo-video-${displayMeta.kind || 'attachment-video'}${isInlineRenaming ? ' is-inline-renaming' : ''}`;
                container.setAttribute('data-href', href);
                container.setAttribute('data-label', displayLabel);
                container.setAttribute('data-kangaroo-id', String(updatedNode.attrs?.id || ''));
                container.setAttribute('data-link-kind', displayMeta.kind || 'attachment-video');
                container.setAttribute('data-kangaroo-path', displayMeta.absolutePath || fallbackAbsolutePath || '');
                container.setAttribute('title', displayLabel || displayMeta.badge || '');

                icon.src = iconInfo.iconUrl;
                icon.alt = displayMeta.badge || displayLabel || 'video';
                label.textContent = displayLabel;
                meta.textContent = getFileCardSizeLabel(displayMeta, href, displayMeta.absolutePath || fallbackAbsolutePath || '') || displayMeta.badge || wt('视频');
                player.title = displayLabel || displayMeta.badge || '';

                if (sourceUrl) {
                    if (player.dataset.kangarooVideoSrc !== sourceUrl) {
                        player.dataset.kangarooVideoSrc = sourceUrl;
                        player.src = sourceUrl;
                        try {
                            player.load();
                        } catch {
                            // Ignore load failures; the player will show the native error state.
                        }
                    }
                    playerFallback.textContent = '';
                    playerShell.dataset.kangarooVideoAvailable = '1';
                    playerShell.dataset.kangarooVideoMissing = '0';
                } else {
                    if (player.dataset.kangarooVideoSrc) {
                        delete player.dataset.kangarooVideoSrc;
                        player.removeAttribute('src');
                        try {
                            player.load();
                        } catch {
                            // Ignore load failures.
                        }
                    }
                    playerFallback.textContent = wt('视频无法预览');
                    playerShell.dataset.kangarooVideoAvailable = '0';
                    playerShell.dataset.kangarooVideoMissing = '1';
                }
            };

            const placeCursorNearSelf = (side = 'before') => {
                const pos = typeof getPos === 'function' ? getPos() : null;
                if (typeof pos !== 'number' || !Number.isFinite(pos)) {
                    return false;
                }

                this.editor?.storage?.kangarooWysiwygInstance?.clearCustomSelections?.();
                return placeCursorNearBlockNode(this.editor, pos, node, side);
            };

            const handleCardEdgePointerDown = (event) => {
                if (event.button !== 0) return false;
                if (isVideoPlayerTarget(event?.target) || isInlineRenameInputTarget(event?.target)) {
                    return false;
                }
                const instance = getInstance();
                if (!instance || instance.shouldSuppressClickSelection?.()) {
                    return false;
                }

                const side = getEdgeHitSideFromClientX(event.clientX, container.getBoundingClientRect());
                if (!side) {
                    return false;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                suppressNextClickSelection = true;
                window.setTimeout(() => {
                    suppressNextClickSelection = false;
                }, 0);
                return placeCursorNearSelf(side);
            };

            const nodeViewApi = {
                dom: container,
                update: (updatedNode) => {
                    if (updatedNode.type.name !== this.name) {
                        return false;
                    }
                    if (updatedNode.eq(node)) {
                        node = updatedNode;
                        return true;
                    }
                    node = updatedNode;
                    syncNodeState(updatedNode);
                    return true;
                },
                selectNode: () => {
                    this.editor?.storage?.kangarooWysiwygInstance?.clearRenderedAssetSelectionClasses?.(container);
                    container.classList.add('ProseMirror-selectednode', 'is-selected');
                },
                deselectNode: () => {
                    container.classList.remove('ProseMirror-selectednode', 'is-selected');
                },
                getPos,
                getNode: () => node,
                getHref: () => String(node.attrs?.href || ''),
                getLabel: () => String(node.attrs?.label || ''),
                getDom: () => container,
                getInfo: () => {
                    const href = String(node.attrs?.href || '').trim();
                    const displayMeta = this.options.resolveDisplayMeta
                        ? this.options.resolveDisplayMeta(href)
                        : getLinkDisplayMeta(href);

                    return {
                        pos: typeof getPos === 'function' ? getPos() : null,
                        node,
                        nodeView: nodeViewApi,
                        element: container,
                        cardKind: 'video',
                        absolutePath: displayMeta.absolutePath || '',
                        href,
                        text: getAttachmentDisplayLabel(href, node.attrs?.label || ''),
                        displayMeta
                    };
                }
            };

            container.__kangarooVideoNodeView = nodeViewApi;
            syncNodeState(node);

            const getInstance = () => this.editor?.storage?.kangarooWysiwygInstance || null;

            const openVideo = (event) => {
                event?.preventDefault?.();
                event?.stopPropagation?.();
                event?.stopImmediatePropagation?.();
                const instance = getInstance();
                if (!instance) return;
                instance.selectVideoNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onOpen;
                if (typeof handler === 'function') {
                    handler(nodeViewApi.getInfo());
                }
            };

            container.addEventListener('click', (event) => {
                if (event.button !== 0) return;
                const instance = getInstance();
                if (!instance || instance.shouldSuppressClickSelection?.()) {
                    return;
                }

                if (suppressNextClickSelection) {
                    suppressNextClickSelection = false;
                    return;
                }

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('[data-kangaroo-video-player]')) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectVideoNode(nodeViewApi, { preserveScroll: true });
                instance.editor.commands.focus(undefined, {
                    scrollIntoView: false
                });
            }, true);

            container.addEventListener('dblclick', (event) => {
                const instance = getInstance();
                if (!instance) return;

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectVideoNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onOpen;
                if (typeof handler === 'function') {
                    handler(nodeViewApi.getInfo());
                }
            }, true);

            container.addEventListener('contextmenu', (event) => {
                const instance = getInstance();
                if (!instance) return;

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    return;
                }
                if (target?.closest?.('[data-kangaroo-video-player]')) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectVideoNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onContextMenu;
                if (typeof handler === 'function') {
                    handler(event, nodeViewApi.getInfo());
                }
            }, true);

            container.addEventListener('dragstart', (event) => {
                const instance = getInstance();
                if (!instance) return;
                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input') || target?.closest?.('[data-kangaroo-video-player]')) {
                    event.preventDefault();
                    event.stopPropagation();
                    event.stopImmediatePropagation?.();
                    return;
                }

                const info = nodeViewApi.getInfo();
                const dragPath = info?.absolutePath || '';
                if (!dragPath) {
                    return;
                }

                instance.selectVideoNode(nodeViewApi, { preserveScroll: true });
                startEditorNodeFileDrag(event, {
                    sourcePath: dragPath,
                    pos: info.pos,
                    kind: info.cardKind || 'video',
                    nodeJSON: typeof info.node?.toJSON === 'function'
                        ? info.node.toJSON()
                        : null
                });
            }, true);

            container.addEventListener('dragend', (event) => {
                if (window.__kangarooAttachmentSystemDragActive) return;
                window.__kangarooPendingEditorNodeDrag = null;
                window.__kangarooFinishAttachmentSystemDrag?.();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
            }, true);

            return {
                ...nodeViewApi,
                ignoreMutation: () => true,
                stopEvent: (event) => {
                    if (container.classList.contains('is-inline-renaming')) {
                        return true;
                    }
                    if (isInlineRenameInputTarget(event?.target) || isVideoPlayerTarget(event?.target)) {
                        return true;
                    }
                    const target = getEventTargetElement(event?.target);
                    if (!target?.closest?.('[data-kangaroo-video]')) {
                        return false;
                    }
                    return ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'].includes(event.type);
                },
                destroy: () => {
                    unobserveDeferredMediaLoad(container);
                    delete container.__kangarooVideoNodeView;
                    if (this.editor?.storage?.kangarooWysiwygInstance?.selectedVideoNodeView === nodeViewApi) {
                        this.editor.storage.kangarooWysiwygInstance.clearSelectedVideoNode();
                    }
                }
            };
        };
    },

    addKeyboardShortcuts() {
        const getInstance = () => this.editor?.storage?.kangarooWysiwygInstance || null;
        return {
            Backspace: () => {
                const instance = getInstance();
                if (instance?.selectedVideoNodeView) {
                    return instance.deleteSelectedVideoNode();
                }

                const { selection } = this.editor.state;
                if (selection?.node?.type?.name !== this.name) return false;
                return this.editor.commands.deleteSelection();
            },
            Delete: () => {
                const instance = getInstance();
                if (instance?.selectedVideoNodeView) {
                    return instance.deleteSelectedVideoNode();
                }

                const { selection } = this.editor.state;
                if (selection?.node?.type?.name !== this.name) return false;
                return this.editor.commands.deleteSelection();
            },
            Enter: () => {
                const instance = getInstance();
                if (instance?.selectedVideoNodeView) {
                    return instance.insertParagraphAfterSelectedVideoNode();
                }

                return insertParagraphAfterSelectedNode(this.editor, 'kangarooVideo');
            }
        };
    }
});

const KangarooPlainTextPasteBehavior = Extension.create({
    name: 'kangarooPlainTextPasteBehavior',
    addProseMirrorPlugins() {
        return [
            new Plugin({
                props: {
                    handlePaste: (view, event) => {
                        if (event.defaultPrevented) {
                            return false;
                        }

                        const instance = this.editor?.storage?.kangarooWysiwygInstance;
                        const clipboardData = event.clipboardData;
                        if (!instance || !clipboardData) {
                            return false;
                        }

                        const hasFiles = Array.from(clipboardData.files || []).length > 0;
                        const rawMarkdown = String(clipboardData.getData('text/markdown') || '');
                        const rawText = String(clipboardData.getData('text/plain') || '');
                        const markdownCandidate = rawMarkdown || rawText;

                        if (hasFiles || !markdownCandidate.trim()) {
                            return false;
                        }

                        const didInsertPlainText = instance.insertPlainText?.(markdownCandidate);
                        if (didInsertPlainText) {
                            event.preventDefault();
                            return true;
                        }

                        const didInsertFallbackText = instance.insertText?.(markdownCandidate);
                        if (didInsertFallbackText !== false) {
                            event.preventDefault();
                            return true;
                        }

                        return false;
                    }
                }
            })
        ];
    }
});

function tryConvertMathTextInput(view, from, to, insertedText) {
    const state = view?.state;
    const $from = state?.doc?.resolve?.(from);
    const $to = state?.doc?.resolve?.(to);
    if (!state || !$from || !$to || !$from.sameParent($to)) return false;
    const parent = $from.parent;
    if (!parent?.isTextblock || parent.type.spec.code) return false;

    const parentStart = $from.start();
    const fromOffset = from - parentStart;
    const toOffset = to - parentStart;
    const currentText = String(parent.textContent || '');
    const nextText = `${currentText.slice(0, fromOffset)}${String(insertedText || '')}${currentText.slice(toOffset)}`;
    const insertedEndOffset = fromOffset + String(insertedText || '').length;
    const blockMathType = state.schema.nodes.kangarooBlockMath;
    const inlineMathType = state.schema.nodes.kangarooInlineMath;

    if (blockMathType) {
        const blockToken = readBlockMathTokenAtStart(`${nextText}\n`);
        if (blockToken && blockToken.raw.trim() === nextText.trim()) {
            try {
                const parentFrom = $from.before($from.depth);
                const parentTo = $from.after($from.depth);
                const tr = state.tr.replaceWith(parentFrom, parentTo, blockMathType.create({
                    latex: blockToken.latex,
                    delimiter: blockToken.delimiter
                }));
                tr.setSelection(NodeSelection.create(tr.doc, parentFrom));
                view.dispatch(tr);
                return true;
            } catch {
                return false;
            }
        }
    }

    if (!inlineMathType) return false;
    let cursor = 0;
    while (cursor < nextText.length) {
        const token = findNextInlineMathToken(nextText, cursor);
        if (!token) break;
        const tokenEnd = token.index + token.raw.length;
        if (tokenEnd === insertedEndOffset) {
            try {
                const replaceFrom = parentStart + token.index;
                const tr = state.tr.replaceWith(replaceFrom, to, inlineMathType.create({
                    latex: token.latex,
                    delimiter: token.delimiter
                }));
                tr.setSelection(Selection.near(tr.doc.resolve(replaceFrom + 1), 1));
                view.dispatch(tr);
                return true;
            } catch {
                return false;
            }
        }
        cursor = tokenEnd;
    }

    return false;
}

const KangarooMathTypingBehavior = Extension.create({
    name: 'kangarooMathTypingBehavior',
    addProseMirrorPlugins() {
        return [
            new Plugin({
                props: {
                    handleTextInput: (view, from, to, text) => tryConvertMathTextInput(view, from, to, text)
                }
            })
        ];
    }
});

const KangarooMarkdownImageTypingBehavior = Extension.create({
    name: 'kangarooMarkdownImageTypingBehavior',
    addProseMirrorPlugins() {
        return [
            new Plugin({
                props: {
                    handleTextInput: (view, from, to, text) => {
                        return tryResolveMarkdownImageInput(view, from, to, text);
                    },
                    handleDOMEvents: {
                        compositionend: (view) => {
                            const instance = this.editor?.storage?.kangarooWysiwygInstance || null;
                            if (!instance) {
                                return false;
                            }

                            window.requestAnimationFrame(() => {
                                if (instance.isApplyingExternalUpdate) return;
                                instance.scheduleMarkdownImageConversion?.();
                            });
                            return false;
                        }
                    }
                }
            })
        ];
    }
});

function moveCaretToLineAfterSelectedCard(editor) {
    const { node, $to } = editor.state.selection;
    if (!['kangarooAttachment', 'kangarooPdf', 'image'].includes(node?.type.name)) return false;

    if (!$to.nodeAfter?.isTextblock) {
        return insertParagraphAfterSelectedNode(editor, node.type.name);
    }

    const tr = editor.state.tr;
    tr.setSelection(TextSelection.create(tr.doc, $to.pos + 1));
    editor.view.dispatch(tr.scrollIntoView());
    return true;
}

const KangarooAssetKeyboardBehavior = Extension.create({
    name: 'kangarooAssetKeyboardBehavior',
    addProseMirrorPlugins() {
        const isAssetNodeType = (typeName) => (
            typeName === 'image'
            || typeName === 'kangarooAttachment'
            || typeName === 'kangarooVideo'
            || typeName === 'kangarooPdf'
        );

        return [
            new Plugin({
                props: {
                    handleDOMEvents: {
                        keydown: (view, event) => {
                            if (event.defaultPrevented) return false;
                            if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing) return false;
                            if (getEventTargetElement(event.target)?.closest('input, textarea, button')) return false;

                            const isSpaceKey = event.key === ' ' || event.key === 'Spacebar' || event.code === 'Space';
                            if (event.key === 'ArrowRight' && this.editor.isEditable
                                && moveCaretToLineAfterSelectedCard(this.editor)) {
                                this.editor.storage.kangarooWysiwygInstance?.clearCustomSelections();
                                view.focus();
                                event.preventDefault();
                                return true;
                            }
                            if (!isSpaceKey) return false;

                            const instance = this.editor?.storage?.kangarooWysiwygInstance || null;
                            const hasSelectedAssetView = Boolean(
                                instance?.selectedImageNodeView
                                || instance?.selectedPdfNodeView
                                || instance?.selectedVideoNodeView
                                || instance?.selectedAttachmentNodeView
                            );
                            const selectedNodeType = String(this.editor?.state?.selection?.node?.type?.name || '');
                            if (!hasSelectedAssetView && !isAssetNodeType(selectedNodeType)) {
                                return false;
                            }

                            event.preventDefault();
                            event.stopPropagation();
                            event.stopImmediatePropagation?.();
                            if (instance?.selectedAttachmentNodeView?.getInfo) {
                                const handler = instance.attachmentInteractionHandlers?.onPreview;
                                if (typeof handler === 'function') {
                                    void handler(instance.selectedAttachmentNodeView.getInfo());
                                }
                            }
                            return true;
                        }
                    }
                }
            })
        ];
    },
    addKeyboardShortcuts() {
        const getInstance = () => this.editor?.storage?.kangarooWysiwygInstance || null;

        return {
            Backspace: () => {
                const instance = getInstance();
                if (!instance) return false;

                if (instance.deleteCurrentEmptyParagraphNearImage()) {
                    return true;
                }

                if (instance.preventImageBackspaceFromTrailingEmptyLine()) {
                    return true;
                }

                if (instance.selectedImageNodeView) {
                    return instance.deleteSelectedImageNode();
                }

                if (instance.selectedPdfNodeView) {
                    return instance.deleteSelectedPdfNode();
                }

                if (instance.selectedVideoNodeView) {
                    return instance.deleteSelectedVideoNode();
                }

                if (instance.selectedAttachmentNodeView) {
                    return instance.deleteSelectedAttachmentNode();
                }

                if (instance.selectedLinkInfo) {
                    return instance.deleteSelectedLink();
                }

                return false;
            },
            Delete: () => {
                const instance = getInstance();
                if (!instance) return false;

                if (instance.selectedImageNodeView) {
                    return instance.deleteSelectedImageNode();
                }

                if (instance.selectedPdfNodeView) {
                    return instance.deleteSelectedPdfNode();
                }

                if (instance.selectedVideoNodeView) {
                    return instance.deleteSelectedVideoNode();
                }

                if (instance.selectedAttachmentNodeView) {
                    return instance.deleteSelectedAttachmentNode();
                }

                if (instance.selectedLinkInfo) {
                    return instance.deleteSelectedLink();
                }

                return false;
            },
            Enter: () => {
                const instance = getInstance();
                const selectedNodeType = this.editor.state.selection.node?.type.name;
                if (['kangarooAttachment', 'kangarooPdf', 'image'].includes(selectedNodeType)) {
                    if (!moveCaretToLineAfterSelectedCard(this.editor)) return false;
                    instance?.clearCustomSelections();
                    this.editor.view.focus();
                    return true;
                }

                if (instance?.selectedVideoNodeView) {
                    return instance.insertParagraphAfterSelectedVideoNode();
                }

                if (instance?.selectedImageNodeView) {
                    return instance.insertParagraphAfterSelectedImageNode();
                }

                return insertParagraphAfterSelectedNode(this.editor, 'image');
            }
        };
    }
});

const KangarooAssetWhitespaceSelectionBehavior = Extension.create({
    name: 'kangarooAssetWhitespaceSelectionBehavior',
    addProseMirrorPlugins() {
        return [
            new Plugin({
                props: {
                    handleDOMEvents: {
                        mousedown: (view, event) => {
                            if (event.defaultPrevented || event.button !== 0) {
                                return false;
                            }

                            const instance = this.editor?.storage?.kangarooWysiwygInstance || null;
                            if (!instance || instance.shouldSuppressClickSelection?.()) {
                                return false;
                            }

                            const hit = getAssetWhitespaceEdgeHitAtPoint(this.editor, event.clientX, event.clientY);
                            if (!hit) {
                                return false;
                            }

                            event.preventDefault();
                            event.stopPropagation();
                            event.stopImmediatePropagation?.();
                            instance.clearCustomSelections?.();
                            return placeCursorNearBlockNode(this.editor, hit.pos, hit.node, hit.side);
                        }
                    }
                }
            })
        ];
    }
});

const KangarooLinkDisplayBehavior = Extension.create({
    name: 'kangarooLinkDisplayBehavior',
    addProseMirrorPlugins() {
        let rafId = null;

        const scheduleRefresh = () => {
            const instance = this.editor?.storage?.kangarooWysiwygInstance;
            if (!instance) return;
            if (rafId != null) {
                window.cancelAnimationFrame(rafId);
            }
            rafId = window.requestAnimationFrame(() => {
                rafId = null;
                instance.refreshLinkDomState();
            });
        };

        return [
            new Plugin({
                view: () => {
                    scheduleRefresh();
                    return {
                        update: (view, prevState) => {
                            if (prevState?.doc?.eq?.(view.state.doc)) {
                                return;
                            }

                            scheduleRefresh();
                        },
                        destroy: () => {
                            if (rafId != null) {
                                window.cancelAnimationFrame(rafId);
                                rafId = null;
                            }
                        }
                    };
                }
            })
        ];
    }
});

const KangarooLinkNormalizationBehavior = Extension.create({
    name: 'kangarooLinkNormalizationBehavior',
    addProseMirrorPlugins() {
        let rafId = null;

        const scheduleNormalize = () => {
            const instance = this.editor?.storage?.kangarooWysiwygInstance;
            if (!instance) return;
            if (rafId != null) {
                window.cancelAnimationFrame(rafId);
            }
            rafId = window.requestAnimationFrame(() => {
                rafId = null;
                if (instance.isApplyingExternalUpdate) return;
                instance.scheduleMarkdownLinkConversion();
                instance.scheduleMarkdownImageConversion();
                instance.runSafeNodeNormalizers();
            });
        };

        return [
            new Plugin({
                view: () => {
                    scheduleNormalize();
                    return {
                        update: (view, prevState) => {
                            if (prevState?.doc?.eq?.(view.state.doc)) {
                                return;
                            }

                            scheduleNormalize();
                        },
                        destroy: () => {
                            if (rafId != null) {
                                window.cancelAnimationFrame(rafId);
                                rafId = null;
                            }
                        }
                    };
                }
            })
        ];
    }
});

const KangarooImageInteractionBehavior = Extension.create({
    name: 'kangarooImageInteractionBehavior',
    addProseMirrorPlugins() {
        const getImageInfoAtEvent = (event) => {
            const instance = this.editor?.storage?.kangarooWysiwygInstance;
            if (!instance) return null;

            const imageInfo = instance.getImageInfoAtPoint(event.clientX, event.clientY);
            if (!imageInfo?.imagePath) {
                return null;
            }

            return { instance, imageInfo };
        };

        return [
            new Plugin({
                props: {
                    handleDOMEvents: {
                        click: (view, event) => {
                            if (event.button !== 0) return false;

                            const info = getImageInfoAtEvent(event);
                            if (!info) return false;
                            if (info.instance.shouldSuppressClickSelection?.()) return false;

                            const targetElement = getEventTargetElement(event.target);
                            if (targetElement?.closest?.('[data-resize-handle]')) {
                                return false;
                            }

                            const selection = window.getSelection?.();
                            if (selection && String(selection).trim()) {
                                return false;
                            }

                            info.instance.selectImage(info.imageInfo, { preserveScroll: true });
                            const handler = info.instance.imageInteractionHandlers?.onSelect;
                            if (typeof handler === 'function') {
                                handler(info.imageInfo);
                            }
                            return false;
                        },
                        dblclick: (view, event) => {
                            const info = getImageInfoAtEvent(event);
                            if (!info) return false;

                            event.preventDefault();
                            event.stopPropagation();
                            info.instance.selectImage(info.imageInfo, { preserveScroll: true });
                            const handler = info.instance.imageInteractionHandlers?.onOpen;
                            if (typeof handler === 'function') {
                                handler(info.imageInfo);
                            }
                            return true;
                        },
                        contextmenu: (view, event) => {
                            const info = getImageInfoAtEvent(event);
                            if (!info) return false;

                            event.preventDefault();
                            event.stopPropagation();
                            info.instance.selectImage(info.imageInfo, { preserveScroll: true });
                            const handler = info.instance.imageInteractionHandlers?.onContextMenu;
                            if (typeof handler === 'function') {
                                handler(event, info.imageInfo);
                            }
                            return true;
                        }
                    }
                }
            })
        ];
    }
});

const KangarooImageDisplayBehavior = Extension.create({
    name: 'kangarooImageDisplayBehavior',
    addProseMirrorPlugins() {
        let rafId = null;

        const scheduleRefresh = () => {
            const instance = this.editor?.storage?.kangarooWysiwygInstance;
            if (!instance) return;
            if (rafId != null) {
                window.cancelAnimationFrame(rafId);
            }
            rafId = window.requestAnimationFrame(() => {
                rafId = null;
                instance.refreshImages();
                instance.refreshRangeSelectionHighlights();
            });
        };

        return [
            new Plugin({
                view: () => {
                    scheduleRefresh();
                    return {
                        update: (view, prevState) => {
                            if (prevState?.doc?.eq?.(view.state.doc)) {
                                return;
                            }

                            scheduleRefresh();
                        },
                        destroy: () => {
                            if (rafId != null) {
                                window.cancelAnimationFrame(rafId);
                                rafId = null;
                            }
                        }
                    };
                }
            })
        ];
    }
});

const KangarooVideoDisplayBehavior = Extension.create({
    name: 'kangarooVideoDisplayBehavior',
    addProseMirrorPlugins() {
        let rafId = null;

        const scheduleRefresh = () => {
            const instance = this.editor?.storage?.kangarooWysiwygInstance;
            if (!instance) return;
            if (rafId != null) {
                window.cancelAnimationFrame(rafId);
            }
            rafId = window.requestAnimationFrame(() => {
                rafId = null;
                instance.refreshVideos?.();
            });
        };

        return [
            new Plugin({
                view: () => {
                    scheduleRefresh();
                    return {
                        update: (view, prevState) => {
                            if (prevState?.doc?.eq?.(view.state.doc)) {
                                return;
                            }

                            scheduleRefresh();
                        },
                        destroy: () => {
                            if (rafId != null) {
                                window.cancelAnimationFrame(rafId);
                                rafId = null;
                            }
                        }
                    };
                }
            })
        ];
    }
});

const KangarooPdf = TiptapNode.create({
    name: 'kangarooPdf',
    group: 'block',
    atom: true,
    draggable: true,
    selectable: true,
    defining: true,
    isolating: true,

    addOptions() {
        return {
            resolveSrc: null,
            resolveDisplayMeta: null
        };
    },

    addAttributes() {
        return {
            href: {
                default: ''
            },
            label: {
                default: ''
            },
            title: {
                default: null
            },
            identity: {
                default: null
            },
            id: {
                default: null
            },
            width: {
                default: 560
            }
        };
    },

    parseHTML() {
        return [
            {
                tag: 'div[data-kangaroo-pdf], span[data-kangaroo-pdf]',
                getAttrs: (element) => {
                    const href = String(element.getAttribute('data-href') || '').trim();
                    const label = String(element.getAttribute('data-label') || '').trim();
                    const rawTitle = String(element.getAttribute('title') || '').trim() || null;
                    const identity = parseAttachmentIdentityFromTitle(rawTitle);
                    const width = parsePdfWidthFromTitle(rawTitle, 560);
                    const title = stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(rawTitle));
                    if (!href) {
                        return false;
                    }

                    return {
                        href,
                        label,
                        title,
                        identity,
                        width,
                        id: String(element.getAttribute('data-kangaroo-id') || '').trim() || null
                    };
                }
            }
        ];
    },

    renderHTML({ HTMLAttributes }) {
        const href = String(HTMLAttributes?.href || '').trim();
        const label = getAttachmentDisplayLabel(href, HTMLAttributes?.label);
        const width = clampPdfPreviewWidth(HTMLAttributes?.width);
        const displayMeta = this.options.resolveDisplayMeta
            ? this.options.resolveDisplayMeta(href)
            : getLinkDisplayMeta(href);
        const markdownTitle = mergePdfWidthIntoTitle(
            mergeAttachmentIdentityIntoTitle(HTMLAttributes?.title || null, HTMLAttributes?.identity || null),
            width
        );
        const iconName = getVscodeFileIconNameForPath(displayMeta, href);
        const sizeLabel = getFileCardSizeLabel(displayMeta, href);

        return ['div', mergeAttributes(HTMLAttributes, {
            'data-kangaroo-pdf': '',
            'data-href': href,
            'data-label': label,
            'data-kangaroo-id': HTMLAttributes?.id || '',
            'data-kangaroo-identity': HTMLAttributes?.identity || '',
            'data-link-kind': displayMeta.kind || 'attachment-pdf',
            'data-kangaroo-path': displayMeta.absolutePath || '',
            title: stripPdfWidthFromTitle(markdownTitle) || displayMeta.title || href || '',
            style: `--kangaroo-pdf-width:${width}px;`,
            class: `kangaroo-file-card kangaroo-pdf-card kangaroo-pdf-${displayMeta.kind || 'attachment-pdf'}`
        }),
            ['span', { class: 'kangaroo-pdf-shell', 'data-kangaroo-pdf-shell': '' },
                ['span', { class: 'kangaroo-pdf-header', 'data-kangaroo-pdf-header': '' },
                    ['span', { class: 'kangaroo-pdf-icon', 'aria-hidden': 'true' }, displayMeta.icon || '📕'],
                    ['span', { class: 'kangaroo-pdf-label' }, label],
                    ['span', { class: 'kangaroo-pdf-badge', 'aria-hidden': 'true' }, displayMeta.badge || 'PDF']
                ],
                ['span', { class: 'kangaroo-pdf-viewer', 'data-kangaroo-pdf-viewer': '' },
                    ['img', {
                        src: '',
                        alt: label,
                        loading: 'lazy',
                        decoding: 'async',
                        draggable: 'false',
                        'data-kangaroo-pdf-element': ''
                    }],
                    ['span', { class: 'kangaroo-pdf-resize-handle', 'data-kangaroo-pdf-resize-handle': '', 'aria-hidden': 'true' }]
                ]
            ]
        ];
    },

    renderText({ node }) {
        return getAttachmentDisplayLabel(node.attrs?.href || '', node.attrs?.label || '');
    },

    renderMarkdown(node) {
        const href = serializeMarkdownHref(node.attrs?.href || '');
        const label = String(node.attrs?.label || '').trim() || decodeLinkLabelFromHref(href);
        const title = mergePdfWidthIntoTitle(
            mergeAttachmentIdentityIntoTitle(node.attrs?.title || null, node.attrs?.identity || null),
            node.attrs?.width
        );
        if (!href) return label;
        return title
            ? `[${escapeMarkdownLinkLabel(label)}](${href} "${escapeMarkdownTitle(title)}")`
            : `[${escapeMarkdownLinkLabel(label)}](${href})`;
    },

    addCommands() {
        return {
            insertPdfAttachment: (relativePath, options = {}) => ({ chain }) => {
                const normalizedRelativePath = normalizeLinkHref(relativePath);
                if (!normalizedRelativePath) {
                    return false;
                }

                const label = String(options.label || '').trim() || decodeLinkLabelFromHref(normalizedRelativePath);
                const title = options.title || null;
                const identity = options.identity || null;
                const width = clampPdfPreviewWidth(options.width);
                const id = options.id || generateStableNodeId('pdf');
                const { insertTrailingParagraph = true } = options;

                const commandChain = chain().focus(undefined, {
                    scrollIntoView: false
                }).insertContent({
                    type: this.name,
                    attrs: {
                        href: normalizedRelativePath,
                        label,
                        title,
                        identity,
                        id,
                        width
                    }
                });

                if (insertTrailingParagraph) {
                    commandChain.enter();
                }

                const didInsert = commandChain.run();
                if (didInsert) {
                    const resolvedSrc = this.options.resolveSrc
                        ? this.options.resolveSrc(normalizedRelativePath)
                        : normalizedRelativePath;
                    void renderPdfPreviewBitmap(resolvedSrc, width).catch(() => null);
                }
                return didInsert;
            }
        };
    },

    addNodeView() {
        return ({ node, getPos }) => {
            const container = document.createElement('div');
            container.dataset.kangarooPdf = '';
            container.contentEditable = 'false';
            container.draggable = true;
            let suppressNextClickSelection = false;

            const shell = document.createElement('span');
            shell.className = 'kangaroo-pdf-shell';
            shell.dataset.kangarooPdfShell = '';

            const header = document.createElement('span');
            header.className = 'kangaroo-pdf-header';
            header.dataset.kangarooPdfHeader = '';
            header.contentEditable = 'false';

            const icon = document.createElement('span');
            icon.className = 'kangaroo-pdf-icon';
            icon.setAttribute('aria-hidden', 'true');
            icon.contentEditable = 'false';

            const label = document.createElement('span');
            label.className = 'kangaroo-pdf-label';
            label.contentEditable = 'false';

            const badge = document.createElement('span');
            badge.className = 'kangaroo-pdf-badge';
            badge.setAttribute('aria-hidden', 'true');
            badge.contentEditable = 'false';

            const viewer = document.createElement('span');
            viewer.className = 'kangaroo-pdf-viewer';
            viewer.dataset.kangarooPdfViewer = '';
            viewer.contentEditable = 'false';
            viewer.style.aspectRatio = '1 / 1.4142';

            const previewImage = document.createElement('img');
            previewImage.dataset.kangarooPdfElement = '';
            previewImage.setAttribute('alt', '');
            previewImage.setAttribute('loading', 'lazy');
            previewImage.setAttribute('decoding', 'async');
            previewImage.draggable = false;
            previewImage.contentEditable = 'false';
            previewImage.style.display = 'none';

            header.appendChild(icon);
            header.appendChild(label);
            header.appendChild(badge);
            viewer.appendChild(previewImage);
            const resizeHandle = document.createElement('span');
            resizeHandle.className = 'kangaroo-pdf-resize-handle';
            resizeHandle.dataset.kangarooPdfResizeHandle = '';
            resizeHandle.contentEditable = 'false';
            shell.appendChild(header);
            shell.appendChild(viewer);
            const footer = document.createElement('span');
            footer.className = 'kangaroo-file-card-footer';
            footer.contentEditable = 'false';

            const footerText = document.createElement('span');
            footerText.className = 'kangaroo-file-card-footer-text';
            footerText.contentEditable = 'false';

            const footerAction = document.createElement('span');
            footerAction.className = 'kangaroo-file-card-footer-action';
            footerAction.setAttribute('aria-hidden', 'true');
            footerAction.contentEditable = 'false';

            footer.appendChild(footerText);
            footer.appendChild(footerAction);
            shell.appendChild(footer);
            shell.appendChild(resizeHandle);
            container.appendChild(shell);

            const getInstance = () => this.editor?.storage?.kangarooWysiwygInstance || null;
            let previewRenderToken = 0;
            let previewIdleTimer = null;
            const renderPdfPreviewNow = async (resolvedSrc, displayLabel, width, identity = '') => {
                const normalizedSrc = normalizePdfPreviewDataSource(resolvedSrc);
                const normalizedIdentity = String(identity || '').trim();
                if (!normalizedSrc) {
                    return;
                }

                const cachedPreview = getCachedPdfPreviewBitmap(normalizedSrc, width);
                if (cachedPreview && applyPdfPreviewBitmap(cachedPreview, previewImage, viewer, normalizedSrc)) {
                    previewImage.dataset.pdfPreviewKey = `${normalizedSrc}:${width}:${displayLabel || ''}`;
                    previewImage.dataset.kangarooPdfPreviewIdentity = normalizedIdentity;
                    return;
                }

                try {
                    const preview = await renderPdfPreviewBitmap(normalizedSrc, width);
                    if (preview?.dataUrl && applyPdfPreviewBitmap(preview, previewImage, viewer, normalizedSrc)) {
                        previewImage.dataset.pdfPreviewKey = `${normalizedSrc}:${width}:${displayLabel || ''}`;
                        previewImage.dataset.kangarooPdfPreviewIdentity = normalizedIdentity;
                    }
                } catch (error) {
                    console.error(`PDF 预览失败: ${displayLabel || normalizedSrc}`, error);
                    keepPdfEditorPreviewStable(previewImage, viewer, displayLabel || 'PDF', {
                        source: normalizedSrc,
                        identity: normalizedIdentity,
                        preserveExisting: true
                    });
                }
            };

            const schedulePdfPreviewImage = (resolvedSrc, displayLabel, width, identity = '') => {
                const normalizedSrc = normalizePdfPreviewDataSource(resolvedSrc);
                const normalizedIdentity = String(identity || '').trim();
                const token = ++previewRenderToken;
                if (previewIdleTimer != null) {
                    window.clearTimeout(previewIdleTimer);
                    previewIdleTimer = null;
                }
                if (!normalizedSrc) {
                    return;
                }

                const renderWhenIdle = async () => {
                    const instance = getInstance();
                    const lastInputAt = Number(instance?.lastDocumentInputAt || 0);
                    const elapsed = Date.now() - lastInputAt;
                    if (elapsed < 700) {
                        previewIdleTimer = window.setTimeout(renderWhenIdle, 700 - elapsed);
                        return;
                    }
                    previewIdleTimer = null;

                    const cachedPreview = getCachedPdfPreviewBitmap(normalizedSrc, width);
                    if (token !== previewRenderToken) {
                        return;
                    }
                    if (cachedPreview && applyPdfPreviewBitmap(cachedPreview, previewImage, viewer, normalizedSrc)) {
                        previewImage.dataset.pdfPreviewKey = `${normalizedSrc}:${width}:${displayLabel || ''}`;
                        previewImage.dataset.kangarooPdfPreviewIdentity = normalizedIdentity;
                        return;
                    }

                    let preview = null;
                    try {
                        preview = await renderPdfPreviewBitmap(normalizedSrc, width);
                    } catch (error) {
                        console.error(`PDF 预览失败: ${displayLabel || normalizedSrc}`, error);
                        keepPdfEditorPreviewStable(previewImage, viewer, displayLabel || 'PDF', {
                            source: normalizedSrc,
                            identity: normalizedIdentity,
                            preserveExisting: true
                        });
                        return;
                    }
                    if (token !== previewRenderToken || !preview?.dataUrl) {
                        return;
                    }
                    await decodePreviewImageDataUrl(preview.dataUrl);
                    if (token !== previewRenderToken) {
                        return;
                    }
                    if (applyPdfPreviewBitmap(preview, previewImage, viewer, normalizedSrc)) {
                        previewImage.dataset.pdfPreviewKey = `${normalizedSrc}:${width}:${displayLabel || ''}`;
                        previewImage.dataset.kangarooPdfPreviewIdentity = normalizedIdentity;
                    }
                };

                previewIdleTimer = window.setTimeout(renderWhenIdle, 180);
            };

            const syncNodeState = (updatedNode = node, options = {}) => {
                const href = String(updatedNode.attrs?.href || '').trim();
                const displayLabel = getAttachmentDisplayLabel(href, updatedNode.attrs?.label || '');
                const width = clampPdfPreviewWidth(updatedNode.attrs?.width);
                const identity = String(updatedNode.attrs?.identity || parseAttachmentIdentityFromTitle(updatedNode.attrs?.title || null) || '').trim();
                const displayMeta = this.options.resolveDisplayMeta
                    ? this.options.resolveDisplayMeta(href)
                    : getLinkDisplayMeta(href);
                const resolvedSrc = this.options.resolveSrc
                    ? this.options.resolveSrc(href)
                    : href;
                const cachedPreview = getCachedPdfPreviewBitmap(normalizePdfPreviewDataSource(resolvedSrc), width);
                const fallbackAbsolutePath = resolvePreviewLinkTarget(href)?.value || '';

                const selectionClasses = ['ProseMirror-selectednode', 'is-selected', 'is-range-selected']
                    .filter((className) => container.classList.contains(className));
                const selection = this.editor?.state?.selection;
                const currentPosition = typeof getPos === 'function' ? getPos() : null;
                const isSelectedNode = selection?.node?.type?.name === this.name
                    && Number.isInteger(currentPosition)
                    && selection.from === currentPosition;
                if (isSelectedNode) {
                    for (const className of ['ProseMirror-selectednode', 'is-selected']) {
                        if (!selectionClasses.includes(className)) {
                            selectionClasses.push(className);
                        }
                    }
                }
                container.className = [
                    `kangaroo-pdf-card kangaroo-pdf-${displayMeta.kind || 'attachment-pdf'}`,
                    ...selectionClasses
                ].join(' ');
                container.setAttribute('data-href', href);
                container.setAttribute('data-label', displayLabel);
                container.setAttribute('data-kangaroo-id', String(updatedNode.attrs?.id || ''));
                container.setAttribute('data-kangaroo-identity', identity);
                container.setAttribute('data-link-kind', displayMeta.kind || 'attachment-pdf');
                container.setAttribute('data-kangaroo-path', displayMeta.absolutePath || fallbackAbsolutePath || '');
                container.setAttribute('data-kangaroo-pdf-width', String(width));
                container.setAttribute('title', stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(updatedNode.attrs?.title || null)) || displayMeta.title || href || '');
                container.style.setProperty('--kangaroo-pdf-width', `${width}px`);
                container.style.width = `${width}px`;

                icon.textContent = displayMeta.icon || '📕';
                label.textContent = displayLabel;
                badge.textContent = displayMeta.badge || 'PDF';
                previewImage.alt = displayLabel || 'PDF';

                if (cachedPreview && applyPdfPreviewBitmap(cachedPreview, previewImage, viewer, normalizePdfPreviewDataSource(resolvedSrc))) {
                    previewImage.dataset.pdfPreviewKey = `${normalizePdfPreviewDataSource(resolvedSrc)}:${width}:${displayLabel || ''}`;
                    previewImage.dataset.kangarooPdfPreviewIdentity = identity;
                }

                keepPdfEditorPreviewStable(previewImage, viewer, displayLabel || 'PDF', { source: resolvedSrc, identity });

                if (options.forcePreview) {
                    previewRenderToken += 1;
                    if (previewIdleTimer != null) {
                        window.clearTimeout(previewIdleTimer);
                        previewIdleTimer = null;
                    }
                    void renderPdfPreviewNow(resolvedSrc, displayLabel, width, identity);
                    return;
                }

                if (cachedPreview) {
                    return;
                }

                schedulePdfPreviewImage(resolvedSrc, displayLabel, width, identity);
            };

            const placeCursorNearSelf = (side = 'before') => {
                const pos = typeof getPos === 'function' ? getPos() : null;
                if (typeof pos !== 'number' || !Number.isFinite(pos)) {
                    return false;
                }

                this.editor?.storage?.kangarooWysiwygInstance?.clearCustomSelections?.();
                return placeCursorNearBlockNode(this.editor, pos, node, side);
            };

            const handleCardEdgePointerDown = (event) => {
                if (event.button !== 0) return false;
                const instance = getInstance();
                if (!instance || instance.shouldSuppressClickSelection?.()) {
                    return false;
                }

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    return false;
                }
                if (target?.closest?.('[data-kangaroo-pdf-resize-handle]')) {
                    return false;
                }

                const side = getEdgeHitSideFromClientX(event.clientX, container.getBoundingClientRect());
                if (!side) {
                    return false;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                suppressNextClickSelection = true;
                window.setTimeout(() => {
                    suppressNextClickSelection = false;
                }, 0);
                return placeCursorNearSelf(side);
            };

            const nodeViewApi = {
                dom: container,
                update: (updatedNode) => {
                    if (updatedNode.type.name !== this.name) {
                        return false;
                    }
                    if (updatedNode.eq(node)) {
                        node = updatedNode;
                        return true;
                    }
                    node = updatedNode;
                    syncNodeState(updatedNode);
                    return true;
                },
                selectNode: () => {
                    this.editor?.storage?.kangarooWysiwygInstance?.clearRenderedAssetSelectionClasses?.(container);
                    container.classList.add('ProseMirror-selectednode', 'is-selected');
                },
                deselectNode: () => {
                    container.classList.remove('ProseMirror-selectednode', 'is-selected');
                },
                getPos,
                getNode: () => node,
                getHref: () => String(node.attrs?.href || ''),
                getLabel: () => String(node.attrs?.label || ''),
                getDom: () => container,
                getFrameElement: () => previewImage,
                refreshPreview: (force = false) => {
                    syncNodeState(node, { forcePreview: force });
                    return true;
                },
                getInfo: () => {
                    const href = String(node.attrs?.href || '').trim();
                    const displayMeta = this.options.resolveDisplayMeta
                        ? this.options.resolveDisplayMeta(href)
                        : getLinkDisplayMeta(href);

                    return {
                        pos: typeof getPos === 'function' ? getPos() : null,
                        node,
                        nodeView: nodeViewApi,
                        element: container,
                        cardKind: 'pdf',
                        absolutePath: displayMeta.absolutePath || '',
                        href,
                        stableId: String(node.attrs?.id || '').trim() || null,
                        text: getAttachmentDisplayLabel(href, node.attrs?.label || ''),
                        displayMeta,
                        frameElement: previewImage
                    };
                }
            };

            container.__kangarooPdfNodeView = nodeViewApi;
            syncNodeState(node);

            let resizeState = null;

            const applyPreviewWidth = (nextWidth) => {
                const width = clampPdfPreviewWidth(nextWidth);
                container.style.setProperty('--kangaroo-pdf-width', `${width}px`);
                container.style.width = `${width}px`;
                return width;
            };

            const updateNodeWidth = (nextWidth) => {
                const pos = typeof getPos === 'function' ? getPos() : null;
                if (typeof pos !== 'number') return;
                const width = clampPdfPreviewWidth(nextWidth);
                const instance = getInstance();
                const currentNode = this.editor.state.doc.nodeAt(pos);
                if (!currentNode || currentNode.type?.name !== this.name) {
                    return;
                }

                this.editor.chain().setNodeSelection(pos).focus(undefined, {
                    scrollIntoView: false
                }).run();

                const attrs = {
                    ...currentNode.attrs,
                    width
                };
                this.editor.view.dispatch(
                    this.editor.state.tr.setNodeMarkup(pos, undefined, attrs)
                );

                if (instance) {
                    const didRewriteMarkdown = instance.updatePdfWidthInCurrentMarkdown(
                        currentNode.attrs?.href || '',
                        width,
                        currentNode.attrs?.identity || null
                    );
                    if (!didRewriteMarkdown) {
                        instance.syncMarkdown();
                    }
                    instance.refreshLineMap();
                    instance.emitChange();
                }
                if (typeof window.__kangarooPersistActiveTabState === 'function') {
                    window.__kangarooPersistActiveTabState(instance?.getValue?.() || null);
                }
            };

            container.addEventListener('click', (event) => {
                if (event.button !== 0) return;
                const instance = getInstance();
                if (!instance || instance.shouldSuppressClickSelection?.()) {
                    return;
                }

                if (suppressNextClickSelection) {
                    suppressNextClickSelection = false;
                    return;
                }

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    return;
                }
                if (target?.closest?.('[data-kangaroo-pdf-resize-handle]')) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectPdfNode(nodeViewApi, { preserveScroll: true });
                instance.editor.commands.focus(undefined, {
                    scrollIntoView: false
                });
            }, true);

            container.addEventListener('dblclick', (event) => {
                const instance = getInstance();
                if (!instance) return;

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectPdfNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onOpen;
                if (typeof handler === 'function') {
                    handler(nodeViewApi.getInfo());
                }
            }, true);

            container.addEventListener('contextmenu', (event) => {
                const instance = getInstance();
                if (!instance) return;

                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                instance.selectPdfNode(nodeViewApi, { preserveScroll: true });
                const handler = instance.attachmentInteractionHandlers?.onContextMenu;
                if (typeof handler === 'function') {
                    handler(event, nodeViewApi.getInfo());
                }
            }, true);

            container.addEventListener('dragstart', (event) => {
                const instance = getInstance();
                if (!instance) return;
                const target = getEventTargetElement(event.target);
                if (target?.closest?.('.attachment-inline-rename-input')) {
                    event.preventDefault();
                    event.stopPropagation();
                    event.stopImmediatePropagation?.();
                    return;
                }

                const info = nodeViewApi.getInfo();
                const dragPath = info?.absolutePath || '';
                if (!dragPath) {
                    return;
                }

                instance.selectPdfNode(nodeViewApi, { preserveScroll: true });
                startEditorNodeFileDrag(event, {
                    sourcePath: dragPath,
                    pos: info.pos,
                    kind: info.cardKind || 'pdf',
                    nodeJSON: typeof info.node?.toJSON === 'function'
                        ? info.node.toJSON()
                        : null
                });
            }, true);

            container.addEventListener('dragend', (event) => {
                if (window.__kangarooAttachmentSystemDragActive) return;
                window.__kangarooPendingEditorNodeDrag = null;
                window.__kangarooFinishAttachmentSystemDrag?.();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
            }, true);

            resizeHandle.addEventListener('mousedown', (event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                const instance = getInstance();
                instance?.selectPdfNode?.(nodeViewApi);

                 document.body.style.cursor = 'nwse-resize';

                resizeState = {
                    startX: event.clientX,
                    startWidth: clampPdfPreviewWidth(node.attrs?.width),
                    currentWidth: clampPdfPreviewWidth(node.attrs?.width)
                };

                const handleMove = (moveEvent) => {
                    if (!resizeState) return;
                    moveEvent.preventDefault();
                    const deltaX = moveEvent.clientX - resizeState.startX;
                    resizeState.currentWidth = applyPreviewWidth(resizeState.startWidth + deltaX);
                };

                const handleUp = () => {
                    if (resizeState) {
                        updateNodeWidth(resizeState.currentWidth);
                    }
                    resizeState = null;
                    document.body.style.cursor = '';
                    window.removeEventListener('mousemove', handleMove, true);
                    window.removeEventListener('mouseup', handleUp, true);
                };

                window.addEventListener('mousemove', handleMove, true);
                window.addEventListener('mouseup', handleUp, true);
            }, true);

            return {
                ...nodeViewApi,
                ignoreMutation: () => true,
                stopEvent: (event) => {
                    if (isPdfInlineRenameInputTarget(event?.target)) {
                        return true;
                    }
                    const target = getEventTargetElement(event?.target);
                    if (!target?.closest?.('[data-kangaroo-pdf]')) {
                        return false;
                    }

                    if (target.closest?.('[data-kangaroo-pdf-viewer]')) {
                        return true;
                    }

                    return ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'].includes(event.type);
                },
                destroy: () => {
                    previewRenderToken += 1;
                    if (previewIdleTimer != null) {
                        window.clearTimeout(previewIdleTimer);
                        previewIdleTimer = null;
                    }
                    unobserveDeferredMediaLoad(container);
                    delete container.__kangarooPdfNodeView;
                    if (this.editor?.storage?.kangarooWysiwygInstance?.selectedPdfNodeView === nodeViewApi) {
                        this.editor.storage.kangarooWysiwygInstance.clearSelectedPdfNode();
                    }
                }
            };
        };
    },

    addKeyboardShortcuts() {
        return {
            Backspace: () => {
                const { selection } = this.editor.state;
                if (selection?.node?.type?.name !== this.name) return false;
                return this.editor.commands.deleteSelection();
            },
            Delete: () => {
                const { selection } = this.editor.state;
                if (selection?.node?.type?.name !== this.name) return false;
                return this.editor.commands.deleteSelection();
            }
        };
    }
});

const KangarooPdfDisplayBehavior = Extension.create({
    name: 'kangarooPdfDisplayBehavior',
    addProseMirrorPlugins() {
        let rafId = null;

        const scheduleRefresh = () => {
            const instance = this.editor?.storage?.kangarooWysiwygInstance;
            if (!instance) return;
            if (rafId != null) {
                window.cancelAnimationFrame(rafId);
            }
            rafId = window.requestAnimationFrame(() => {
                rafId = null;
                instance.refreshPdfs?.();
            });
        };

        return [
            new Plugin({
                view: () => {
                    scheduleRefresh();
                    return {
                        update: (view, prevState) => {
                            if (prevState?.doc?.eq?.(view.state.doc)) {
                                return;
                            }

                            scheduleRefresh();
                        },
                        destroy: () => {
                            if (rafId != null) {
                                window.cancelAnimationFrame(rafId);
                                rafId = null;
                            }
                        }
                    };
                }
            })
        ];
    }
});

const KangarooGeneralLinkInteractionBehavior = Extension.create({
    name: 'kangarooGeneralLinkInteractionBehavior',
    addProseMirrorPlugins() {
        const getLinkInfoAtEvent = (event) => {
            const instance = this.editor?.storage?.kangarooWysiwygInstance;
            if (!instance) return null;

            const linkInfo = instance.getLinkInfoAtPoint(event.clientX, event.clientY);
            if (!linkInfo) return null;

            const kind = String(linkInfo.displayMeta?.kind || '');
            const isAttachmentCard = kind === 'attachment-file' || kind === 'attachment-folder' || kind === 'attachment-missing';
            if (isAttachmentCard) {
                return null;
            }

            return { instance, linkInfo };
        };

        return [
            new Plugin({
                props: {
                    handleDOMEvents: {
                        dblclick: (view, event) => {
                            const info = getLinkInfoAtEvent(event);
                            if (!info) return false;

                            event.preventDefault();
                            event.stopPropagation();
                            info.instance.selectLink(info.linkInfo);
                            const handler = info.instance.linkInteractionHandlers?.onOpen;
                            if (typeof handler === 'function') {
                                handler(info.linkInfo);
                            }
                            return true;
                        },
                        contextmenu: (view, event) => {
                            const info = getLinkInfoAtEvent(event);
                            if (!info) return false;

                            event.preventDefault();
                            event.stopPropagation();
                            info.instance.selectLink(info.linkInfo);
                            const handler = info.instance.linkInteractionHandlers?.onContextMenu;
                            if (typeof handler === 'function') {
                                handler(event, info.linkInfo);
                            }
                            return true;
                        }
                    }
                }
            })
        ];
    }
});

class KangarooWysiwygEditor {
    constructor(container, initialMarkdown = '', options = {}) {
        this.container = container;
        this.listeners = new Set();
        this.lineBlocks = [];
        this.activeHighlightElement = null;
        this.clearHighlightTimer = null;
        this.lineMapRefreshTimer = null;
        this.rangeSelectionHighlightFrame = null;
        this.isApplyingExternalUpdate = false;
        this.currentMarkdown = normalizeMarkdown(initialMarkdown);
        this.markdownDirty = false;
        this.currentDocumentJson = null;
        this.currentDocumentDoc = null;
        this.bundlePath = null;
        this.pendingMarkdownLinkConversion = false;
        this.selectedImageNodeView = null;
        this.selectedPdfNodeView = null;
        this.selectedVideoNodeView = null;
        this.selectedLinkInfo = null;
        this.selectedLinkElement = null;
        this.selectedLinkOverlay = null;
        this.attachmentInteractionHandlers = {
            onOpen: null,
            onPreview: null,
            onContextMenu: null
        };
        this.imageInteractionHandlers = {
            onSelect: null,
            onOpen: null,
            onContextMenu: null
        };
        this.linkInteractionHandlers = {
            onOpen: null,
            onContextMenu: null
        };
        this.deleteInteractionHandlers = {
            onBeforeDelete: null,
            onAfterDelete: null
        };
        this.taskInteractionHandlers = {
            onCheckedChange: null
        };
        this.pointerInteraction = {
            active: false,
            moved: false,
            startX: 0,
            startY: 0,
            suppressClickUntil: 0
        };
        this.kindAnchors = {
            heading: [],
            task: [],
            attachment: []
        };
        this.docKindAnchors = {
            heading: [],
            task: [],
            attachment: []
        };

        if (options.clearContainer !== false) {
            container.innerHTML = '';
        }

        this.host = document.createElement('div');
        this.host.className = 'wysiwyg-editor-host';

        this.root = document.createElement('div');
        this.root.className = 'wysiwyg-editor-root';
        this.host.appendChild(this.root);

        this.selectedLinkOverlay = document.createElement('div');
        this.selectedLinkOverlay.className = 'wysiwyg-link-selection';
        this.host.appendChild(this.selectedLinkOverlay);
        container.appendChild(this.host);
        this.selectedAttachmentNodeView = null;
        this.lastDocumentInputAt = 0;

        this.editor = new Editor({
            element: this.root,
            content: prepareMarkdownForEditorParsing(this.currentMarkdown),
            contentType: 'markdown',
            autofocus: false,
            extensions: [
                StarterKit.configure({
                    link: false,
                    dropcursor: {
                        color: 'var(--editor-dropcursor-color)',
                        width: 3
                    }
                }),
                GapCursor,
                Underline,
                KangarooTextColor,
                KangarooTextHighlight,
                KangarooPlainTextPasteBehavior,
                KangarooMathTypingBehavior,
                KangarooMarkdownImageTypingBehavior,
                KangarooAssetKeyboardBehavior,
                KangarooHeadingKeyboardBehavior,
                KangarooLinkDisplayBehavior,
                KangarooLinkNormalizationBehavior,
                KangarooImageDisplayBehavior,
                KangarooPdfDisplayBehavior,
                KangarooVideoDisplayBehavior,
                KangarooImageInteractionBehavior,
                KangarooGeneralLinkInteractionBehavior,
                KangarooAssetWhitespaceSelectionBehavior,
                KangarooLink.configure({
                    autolink: false,
                    linkOnPaste: false,
                    protocols: ['http', 'https', 'file', 'mailto', 'zotero'],
                    resolveDisplayMeta: (href) => this.resolveLinkDisplayMeta(href)
                }),
                KangarooInlineMath,
                KangarooBlockMath,
                ...createTableExtensions(),
                KangarooAttachment.configure({
                    resolveDisplayMeta: (href) => this.resolveLinkDisplayMeta(href)
                }),
                KangarooPdf.configure({
                    resolveDisplayMeta: (href) => this.resolveLinkDisplayMeta(href),
                    resolveSrc: (href) => this.resolveDisplaySource(href)
                }),
                KangarooVideo.configure({
                    resolveDisplayMeta: (href) => this.resolveLinkDisplayMeta(href),
                    resolveSrc: (href) => this.resolveDisplaySource(href)
                }),
                TaskList,
                KangarooTaskDateInput,
                KangarooTaskItem.configure({
                    nested: true
                }),
                KangarooImage.configure({
                    resolveSrc: (src) => this.resolveDisplaySource(src)
                }),
                KangarooMarkdown.configure({
                    markedOptions: {
                        gfm: true,
                        breaks: true
                    }
                })
            ],
            editorProps: {
                attributes: {
                    class: 'kangaroo-prosemirror'
                }
                ,
                clipboardTextSerializer: (slice) => serializeClipboardSliceToMarkdown(this, slice, {
                    stripTaskTimestamps: true
                })
            },
            onCreate: () => {
                this.normalizeTaskHeadingNodesFromText();
                this.runSafeNodeNormalizers();
                captureEditorDocumentState(this);
                this.syncMarkdown();
                this.refreshLineMap();
                this.refreshRangeSelectionHighlights();
            },
            onSelectionUpdate: () => {
                this.scheduleRefreshLineMap();
                this.syncSelectedLinkWithSelection();
                this.scheduleRefreshRangeSelectionHighlights();
                this.emitSelectionChange();
            },
            onUpdate: () => {
                if (this.isApplyingExternalUpdate) return;
                this.lastDocumentInputAt = Date.now();
                if (this.normalizeTaskHeadingNodesFromText()) {
                    this.runSafeNodeNormalizers();
                    return;
                }
                const normalizerResult = this.runSafeNodeNormalizers();
                if (Object.values(normalizerResult).some(Boolean)) {
                    return;
                }

                const nextDocumentDoc = this.editor?.state?.doc || null;
                if (nextDocumentDoc && this.currentDocumentDoc && nextDocumentDoc.eq(this.currentDocumentDoc)) {
                    return;
                }

                this.currentDocumentDoc = nextDocumentDoc;
                this.markdownDirty = true;
                this.scheduleRefreshLineMap();
                this.scheduleRefreshRangeSelectionHighlights();
                this.emitChange();
            }
        });
        this.editor.storage.kangarooWysiwygInstance = this;
        this.getAttachmentIconInfo = getAttachmentIconInfo;
        this.getVscodeFileIconNameForPath = getVscodeFileIconNameForPath;
        this.getVscodeIconUrl = getVscodeIconUrl;
        this.editor.kangarooTaskInteractionHandlers = this.taskInteractionHandlers;

        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.refreshLineMap();
        this.root.addEventListener('mousedown', (event) => {
            const targetElement = getEventTargetElement(event.target);
            if (targetElement?.closest?.('[data-resize-container][data-node="image"]')) {
                return;
            }

            if (targetElement?.closest?.('a.kangaroo-link')) {
                return;
            }

            if (targetElement?.closest?.('[data-kangaroo-attachment]')) {
                return;
            }

            if (targetElement?.closest?.('[data-kangaroo-pdf]')) {
                return;
            }

            if (targetElement?.closest?.('[data-kangaroo-video]')) {
                return;
            }

            this.clearSelectedImageNode();
            this.clearSelectedPdfNode();
            this.clearSelectedVideoNode();
            this.clearSelectedAttachmentNode();
            this.clearSelectedLink();
        }, true);
    this.host.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return;
        if (this.handleLeadingAssetBlankAreaClick(event)) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        if (this.handleTrailingBlankAreaClick(event)) {
            event.preventDefault();
            event.stopPropagation();
        }
    }, true);
    this._handleDocumentMouseDownForAssetBlankArea = (event) => {
        if (this.host?.hidden) return;
        if (event.button !== 0) return;
        if (!this.handleLeadingAssetBlankAreaClick(event)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
    };
    document.addEventListener('mousedown', this._handleDocumentMouseDownForAssetBlankArea, true);
        this.root.addEventListener('change', (event) => {
            const targetElement = getEventTargetElement(event.target);
            if (!(targetElement instanceof HTMLInputElement) || targetElement.type !== 'checkbox') {
                return;
            }

            if (!targetElement.closest('li[data-type="taskItem"]')) {
                return;
            }

            window.requestAnimationFrame(() => {
                this.syncMarkdown();
                this.refreshLineMap();
                this.refreshLinkDomState();
                this.emitChange();
            });
        }, true);
        this.host.addEventListener('scroll', () => {
            this.updateSelectedLinkOverlay();
        }, { passive: true });
    }

    destroy() {
        if (this.clearHighlightTimer) {
            window.clearTimeout(this.clearHighlightTimer);
            this.clearHighlightTimer = null;
        }
        if (this.lineMapRefreshTimer) {
            window.clearTimeout(this.lineMapRefreshTimer);
            this.lineMapRefreshTimer = null;
        }
        if (this.rangeSelectionHighlightFrame) {
            window.cancelAnimationFrame(this.rangeSelectionHighlightFrame);
            this.rangeSelectionHighlightFrame = null;
        }

        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();
        if (this._handleDocumentMouseDownForAssetBlankArea) {
            document.removeEventListener('mousedown', this._handleDocumentMouseDownForAssetBlankArea, true);
            this._handleDocumentMouseDownForAssetBlankArea = null;
        }
        this.editor.destroy();
    }

    getValue() {
        const liveDoc = this.editor?.state?.doc || null;
        if (!this.markdownDirty && liveDoc && this.currentDocumentDoc && liveDoc.eq(this.currentDocumentDoc)) {
            return this.currentMarkdown;
        }
        return this.syncMarkdown();
    }

    getDocumentJson() {
        try {
            return cloneSerializableValue(this.editor?.getJSON?.() || this.currentDocumentJson);
        } catch {
            return null;
        }
    }

    getLiveMarkdownSnapshot() {
        try {
            return this.getValue();
        } catch {
            return this.currentMarkdown;
        }
    }

    getSelectionSnapshot() {
        const selection = this.editor?.state?.selection;
        if (!selection) return null;
        return {
            from: selection.from,
            to: selection.to,
            scrollTop: this.host ? this.host.scrollTop : 0,
            scrollLeft: this.host ? this.host.scrollLeft : 0
        };
    }

    restoreSelectionSnapshot(snapshot, options = {}) {
        if (!snapshot || !this.editor?.state?.doc) return false;
        const { scrollIntoView = false, focus = true } = options;
        const maxPos = Math.max(this.editor.state.doc.content.size, 1);
        const from = clampNumber(snapshot.from, 1, maxPos);
        const to = clampNumber(snapshot.to, 1, maxPos);
        const restoreViewport = () => {
            if (!this.host) return;
            if (Number.isFinite(snapshot.scrollTop)) {
                this.host.scrollTop = Math.max(0, snapshot.scrollTop);
            }
            if (Number.isFinite(snapshot.scrollLeft)) {
                this.host.scrollLeft = Math.max(0, snapshot.scrollLeft);
            }
        };

        try {
            const commandChain = this.editor.chain();
            if (focus) {
                commandChain.focus(undefined, { scrollIntoView });
            }
            commandChain.setTextSelection({ from, to }).run();
            restoreViewport();
            window.requestAnimationFrame?.(restoreViewport);
            return true;
        } catch {
            restoreViewport();
            return false;
        }
    }

    setValue(markdown, options = {}) {
        const {
            emitChange = false,
            preserveSelection = false,
            preserveViewport = false,
            forceRebuild = false
        } = options;
        const nextMarkdown = stripTaskCompletionTimestampsFromMarkdown(normalizeMarkdown(markdown));
        const liveMarkdown = normalizeMarkdown(this.editor?.getMarkdown?.() || '');
        const selectionSnapshot = preserveSelection
            ? {
                from: this.editor?.state?.selection?.from ?? 1,
                to: this.editor?.state?.selection?.to ?? 1
            }
            : null;
        const viewportSnapshot = preserveViewport && this.host
            ? {
                top: this.host.scrollTop,
                left: this.host.scrollLeft
            }
            : null;

        if (!forceRebuild && nextMarkdown === this.currentMarkdown && liveMarkdown === this.currentMarkdown) {
            this.clearSelectedImageNode();
            this.clearSelectedPdfNode();
            this.clearSelectedVideoNode();
            this.clearSelectedAttachmentNode();
            this.clearSelectedLink();
            clearBrowserSelection();
            if (selectionSnapshot) {
                this.restoreSelectionSnapshot(selectionSnapshot, { scrollIntoView: false });
            } else {
                resetEditorSelectionToDocumentStart(this.editor);
            }
            if (viewportSnapshot) {
                this.host.scrollTop = viewportSnapshot.top;
                this.host.scrollLeft = viewportSnapshot.left;
            }
            if (emitChange) {
                this.emitChange();
            }
            return;
        }

        this.currentMarkdown = nextMarkdown;
        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();
        clearBrowserSelection();
        this.isApplyingExternalUpdate = true;
        this.editor.commands.setContent(prepareMarkdownForEditorParsing(this.currentMarkdown), {
            contentType: 'markdown',
            emitUpdate: false
        });
        this.normalizeTaskHeadingNodesFromText();
        const {
            didAssignStableIds,
            didRepair,
            didNormalizeAttachment,
            didNormalizePdf,
            didNormalizeVideo
        } = this.runSafeNodeNormalizers();
        this.isApplyingExternalUpdate = false;
        if (didAssignStableIds || didRepair || didNormalizeAttachment || didNormalizePdf || didNormalizeVideo) {
            this.syncMarkdown();
        }
        if (selectionSnapshot) {
            this.restoreSelectionSnapshot(selectionSnapshot, { scrollIntoView: false });
        } else {
            resetEditorSelectionToDocumentStart(this.editor);
        }
        if (viewportSnapshot) {
            this.host.scrollTop = viewportSnapshot.top;
            this.host.scrollLeft = viewportSnapshot.left;
        }
        this.refreshLineMap();
        this.refreshLinkDomState();
        this.refreshAttachmentNodeLabels();
        this.refreshRangeSelectionHighlights();

        if (emitChange) {
            this.emitChange();
        }
    }

    setDocumentJson(documentJson, options = {}) {
        const {
            emitChange = false,
            preserveSelection = false,
            preserveViewport = false,
            forceRebuild = false
        } = options;
        const nextDocumentJson = cloneSerializableValue(documentJson);
        if (!nextDocumentJson) {
            return false;
        }
        const migratedDocumentJson = migrateLegacyLinkMarksToEditableMarkdownJson(
            migrateInlineMediaNodesToBlockJson(nextDocumentJson)
        );

        const selectionSnapshot = preserveSelection
            ? {
                from: this.editor?.state?.selection?.from ?? 1,
                to: this.editor?.state?.selection?.to ?? 1
            }
            : null;
        const viewportSnapshot = preserveViewport && this.host
            ? {
                top: this.host.scrollTop,
                left: this.host.scrollLeft
            }
            : null;

        if (!forceRebuild && isLiveEditorDocumentEqualToJson(this.editor, migratedDocumentJson)) {
            if (selectionSnapshot) {
                this.restoreSelectionSnapshot(selectionSnapshot, { scrollIntoView: false });
            } else {
                resetEditorSelectionToDocumentStart(this.editor);
            }
            if (viewportSnapshot) {
                this.host.scrollTop = viewportSnapshot.top;
                this.host.scrollLeft = viewportSnapshot.left;
            }
            if (emitChange) {
                this.emitChange();
            }
            return true;
        }

        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();
        clearBrowserSelection();
        try {
            this.isApplyingExternalUpdate = true;
            this.editor.commands.setContent(migratedDocumentJson, {
                emitUpdate: false
            });
            this.normalizeTaskHeadingNodesFromText();
            this.runSafeNodeNormalizers();
        } catch {
            this.isApplyingExternalUpdate = false;
            return false;
        }
        this.isApplyingExternalUpdate = false;
        this.syncMarkdown();

        if (selectionSnapshot) {
            this.restoreSelectionSnapshot(selectionSnapshot, { scrollIntoView: false });
        } else {
            resetEditorSelectionToDocumentStart(this.editor);
        }
        if (viewportSnapshot) {
            this.host.scrollTop = viewportSnapshot.top;
            this.host.scrollLeft = viewportSnapshot.left;
        }
        this.refreshLineMap();
        this.refreshLinkDomState();
        this.refreshAttachmentNodeLabels();
        this.refreshRangeSelectionHighlights();

        if (emitChange) {
            this.emitChange();
        }
        return true;
    }

    refreshDisplayState() {
        const liveDocumentDoc = this.editor?.state?.doc || null;
        if (liveDocumentDoc && this.currentDocumentDoc && liveDocumentDoc.eq(this.currentDocumentDoc)) {
            return false;
        }
        if (isLiveEditorDocumentEqualToJson(this.editor, this.currentDocumentJson)) {
            this.currentDocumentDoc = liveDocumentDoc;
            return false;
        }

        const selection = {
            from: this.editor.state.selection.from,
            to: this.editor.state.selection.to
        };

        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();

        this.isApplyingExternalUpdate = true;
        this.editor.commands.setContent(this.currentDocumentJson || this.editor.getJSON(), {
            emitUpdate: false
        });
        this.normalizeTaskHeadingNodesFromText();
        const {
            didAssignStableIds,
            didRepair,
            didNormalizeAttachment,
            didNormalizePdf,
            didNormalizeVideo
        } = this.runSafeNodeNormalizers();
        const didChange = didAssignStableIds || didRepair || didNormalizeAttachment || didNormalizePdf || didNormalizeVideo;
        this.isApplyingExternalUpdate = false;
        if (didChange) {
            this.syncMarkdown();
        }
        captureEditorDocumentState(this);

        const maxPos = Math.max(this.editor.state.doc.content.size, 1);
        const from = clampNumber(selection.from, 1, maxPos);
        const to = clampNumber(selection.to, 1, maxPos);
        this.editor.chain().setTextSelection({ from, to }).run();
        this.refreshLineMap();
        this.refreshLinkDomState();
        this.refreshAttachmentNodeLabels();
        this.refreshRangeSelectionHighlights();
        return didChange;
    }

    runSafeNodeNormalizers() {
        const safeRun = (fn, label) => {
            try {
                return Boolean(fn.call(this));
            } catch (error) {
                console.warn(`[Kangaroo] 跳过 ${label} 归一化：`, error);
                return false;
            }
        };

        return {
            didRepair: safeRun(this.repairAttachmentReferencesByIdentity, '附件引用修复'),
            didNormalizeAttachment: safeRun(this.normalizeAttachmentNodes, '附件节点'),
            didNormalizePdf: safeRun(this.normalizePdfNodes, 'PDF 节点'),
            didNormalizeVideo: safeRun(this.normalizeVideoNodes, '视频节点'),
            didAssignStableIds: safeRun(this.ensureStableNodeIds, '稳定节点 id')
        };
    }

    updateAttachmentReferencesAfterRename(oldAbsolutePath, newAbsolutePath) {
        const previousAbsolutePath = path.resolve(String(oldAbsolutePath || ''));
        const nextAbsolutePath = path.resolve(String(newAbsolutePath || ''));
        if (!this.bundlePath || !previousAbsolutePath || !nextAbsolutePath) {
            return false;
        }

        let isDirectoryRename = false;
        try {
            isDirectoryRename = fs.existsSync(previousAbsolutePath) && fs.statSync(previousAbsolutePath).isDirectory();
        } catch {
            isDirectoryRename = false;
        }

        const oldRelativeHref = normalizeLinkHref(path.relative(this.bundlePath, previousAbsolutePath));
        const nextRelativeHref = normalizeLinkHref(path.relative(this.bundlePath, nextAbsolutePath));
        if (!oldRelativeHref || !nextRelativeHref) {
            return false;
        }

        const normalizedOldPrefix = oldRelativeHref.replace(/\/+$/, '');
        const oldRelativePrefix = `${normalizedOldPrefix}/`;

        const previousIdentity = getAttachmentIdentityFromPath(previousAbsolutePath);
        const nextIdentity = getAttachmentIdentityFromPath(nextAbsolutePath) || previousIdentity;
        const nextLabel = safeDecodeUri(path.basename(nextRelativeHref)) || decodeLinkLabelFromHref(nextRelativeHref);
        const resolveAnyLocalPath = (href) => {
            const normalizedHref = normalizeLinkHref(href).replace(/^\.?\//, '');
            if (!normalizedHref) return '';

            const attachmentPath = this.resolveAttachmentAbsolutePath(normalizedHref);
            if (attachmentPath) return path.resolve(attachmentPath);

            const localPath = resolveLocalHref(normalizedHref, this.bundlePath);
            return localPath ? path.resolve(localPath) : '';
        };

        const shouldMatchAttachmentRef = (href, title = null, identityAttr = null) => {
            const normalizedHref = normalizeLinkHref(href).replace(/^\.?\//, '');
            const resolvedAbsolutePath = resolveAnyLocalPath(normalizedHref);
            const effectiveIdentity = identityAttr || parseAttachmentIdentityFromTitle(title) || (resolvedAbsolutePath ? getAttachmentIdentityFromPath(resolvedAbsolutePath) : null);
            const isAttachmentHref = normalizedHref.startsWith('attachments/');

            if (isDirectoryRename) {
                return (isAttachmentHref && (
                        normalizedHref === normalizedOldPrefix
                        || normalizedHref.startsWith(oldRelativePrefix)
                    ))
                    || (resolvedAbsolutePath && (
                        resolvedAbsolutePath === previousAbsolutePath
                        || !path.relative(previousAbsolutePath, resolvedAbsolutePath).startsWith('..')
                    ))
                    || (Boolean(previousIdentity) && effectiveIdentity === previousIdentity);
            }

            return (isAttachmentHref && normalizedHref === oldRelativeHref)
                || (resolvedAbsolutePath && resolvedAbsolutePath === previousAbsolutePath)
                || (Boolean(previousIdentity) && effectiveIdentity === previousIdentity);
        };

        const buildNextTitle = (title, identity, width = null) => {
            let nextTitle = mergeAttachmentIdentityIntoTitle(stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(title || null)), identity);
            if (width != null) {
                nextTitle = mergePdfWidthIntoTitle(nextTitle, width);
            }
            return nextTitle;
        };

        let tr = this.editor.state.tr.setMeta('addToHistory', false);
        let didChange = false;
        const linkMark = this.editor.state.schema.marks.link;

        if (linkMark) {
            const ranges = collectLinkMarkRanges(this.editor.state.doc, linkMark);
            for (let index = ranges.length - 1; index >= 0; index--) {
                const range = ranges[index];
                if (!shouldMatchAttachmentRef(range.attrs?.href || '', range.attrs?.title || null, null)) {
                    continue;
                }

                const nextTitle = buildNextTitle(range.attrs?.title || null, nextIdentity, isPdfAttachmentHref(nextRelativeHref) ? parsePdfWidthFromTitle(range.attrs?.title || null, 560) : null);
                const normalizedRangeHref = normalizeLinkHref(range.attrs?.href || '').replace(/^\.?\//, '');
                let nextRangeHref = nextRelativeHref;
                if (isDirectoryRename && normalizedRangeHref.startsWith(normalizedOldPrefix)) {
                    nextRangeHref = `${nextRelativeHref}${normalizedRangeHref.slice(normalizedOldPrefix.length)}`;
                }
                const parsedRange = parseEditableMarkdownLinkSource(range.text);
                const nextRangeLabel = parsedRange?.label
                    || safeDecodeUri(path.basename(nextRangeHref))
                    || decodeLinkLabelFromHref(nextRangeHref);
                const nextRangeSource = composeEditableMarkdownLinkSource(nextRangeLabel, nextRangeHref, nextTitle);
                tr = tr.insertText(nextRangeSource, range.from, range.to);
                tr = tr.addMark(
                    range.from,
                    range.from + nextRangeSource.length,
                    linkMark.create({
                        ...range.attrs,
                        href: nextRangeHref,
                        title: nextTitle
                    })
                );
                didChange = true;
            }
        }

        this.editor.state.doc.descendants((node, pos) => {
            const typeName = node?.type?.name;
            if (!['kangarooAttachment', 'kangarooVideo', 'kangarooPdf'].includes(typeName)) {
                return true;
            }

            if (!shouldMatchAttachmentRef(node.attrs?.href || '', node.attrs?.title || null, node.attrs?.identity || null)) {
                return true;
            }

            const normalizedNodeHref = normalizeLinkHref(node.attrs?.href || '').replace(/^\.?\//, '');
            let nextNodeHref = nextRelativeHref;
            if (isDirectoryRename && normalizedNodeHref.startsWith(normalizedOldPrefix)) {
                nextNodeHref = `${nextRelativeHref}${normalizedNodeHref.slice(normalizedOldPrefix.length)}`;
            }
            if (!normalizedNodeHref.startsWith('attachments/')) {
                nextNodeHref = nextRelativeHref;
            }
            const nextNodeLabel = safeDecodeUri(path.basename(nextNodeHref)) || decodeLinkLabelFromHref(nextNodeHref);
            const nextAttrs = {
                ...node.attrs,
                href: nextNodeHref,
                label: nextNodeLabel,
                title: buildNextTitle(node.attrs?.title || null, nextIdentity, typeName === 'kangarooPdf' ? clampPdfPreviewWidth(node.attrs?.width) : null),
                identity: nextIdentity
            };

            tr = tr.setNodeMarkup(pos, undefined, nextAttrs);
            didChange = true;
            return true;
        });

        if (!didChange) {
            return false;
        }

        this.editor.view.dispatch(tr);
        this.syncMarkdown();
        this.refreshLineMap();
        this.refreshLinkDomState();
        this.refreshAttachmentNodeLabels();
        this.refreshRangeSelectionHighlights();
        this.emitChange();
        return true;
    }

    updatePdfWidthInCurrentMarkdown(href, width, identity = null) {
        const normalizedTargetHref = normalizeLinkHref(href).replace(/^\.?\//, '');
        if (!normalizedTargetHref || !isPdfAttachmentHref(normalizedTargetHref)) {
            return false;
        }

        const targetIdentity = String(identity || '').trim();
        const nextWidth = clampPdfPreviewWidth(width);
        const attachmentRegex = /\[((?:\\[\s\S]|[^\]\\])*)\]\((?:\.?\/)?(attachments\/(?:<[^>]+>|[^)\s]+))(?:\s+"((?:[^"\\]|\\.)*)")?\)/g;

        let didChange = false;
        const nextMarkdown = this.currentMarkdown.replace(attachmentRegex, (fullMatch, rawLabel, rawHref, rawTitle = '') => {
            const normalizedHref = normalizeLinkHref(String(rawHref || '').replace(/^<|>$/g, '')).replace(/^\.?\//, '');
            if (normalizedHref !== normalizedTargetHref || !isPdfAttachmentHref(normalizedHref)) {
                return fullMatch;
            }

            const currentIdentity = parseAttachmentIdentityFromTitle(rawTitle || '');
            if (targetIdentity && currentIdentity && currentIdentity !== targetIdentity) {
                return fullMatch;
            }

            const nextTitle = mergePdfWidthIntoTitle(
                mergeAttachmentIdentityIntoTitle(
                    stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(rawTitle || '')),
                    targetIdentity || currentIdentity || null
                ),
                nextWidth
            );

            didChange = true;
            return `[${rawLabel}](${serializeMarkdownHref(normalizedHref)} "${escapeMarkdownTitle(nextTitle)}")`;
        });

        if (!didChange) {
            return false;
        }

        this.currentMarkdown = normalizeMarkdown(nextMarkdown);
        return true;
    }

    focus() {
        this.editor.commands.focus();
    }

    beginPointerInteraction(clientX, clientY) {
        this.pointerInteraction.active = true;
        this.pointerInteraction.moved = false;
        this.pointerInteraction.startX = Number(clientX) || 0;
        this.pointerInteraction.startY = Number(clientY) || 0;
    }

    trackPointerInteraction(clientX, clientY) {
        if (!this.pointerInteraction.active) return;
        const deltaX = Math.abs((Number(clientX) || 0) - this.pointerInteraction.startX);
        const deltaY = Math.abs((Number(clientY) || 0) - this.pointerInteraction.startY);
        if (deltaX >= 4 || deltaY >= 4) {
            this.pointerInteraction.moved = true;
        }
    }

    endPointerInteraction() {
        if (this.pointerInteraction.active && this.pointerInteraction.moved) {
            this.pointerInteraction.suppressClickUntil = Date.now() + 180;
        }
        this.pointerInteraction.active = false;
        this.pointerInteraction.moved = false;
    }

    shouldSuppressClickSelection() {
        return Date.now() <= this.pointerInteraction.suppressClickUntil;
    }

    preventImageBackspaceFromTrailingEmptyLine() {
        const { selection } = this.editor.state;
        if (!selection?.empty || selection?.node) return false;

        const { $from } = selection;
        const currentParent = $from.parent;
        if (!currentParent?.isTextblock) return false;

        if (isImageContainerNode(currentParent) && $from.parentOffset >= currentParent.content.size) {
            const currentParentStart = $from.before($from.depth);
            return this.selectImageNodeAtDocPos(findLastImageNodePos(currentParent, currentParentStart));
        }

        return false;
    }

    deleteCurrentEmptyParagraphNearImage() {
        const { selection } = this.editor.state;
        if (!selection?.empty || selection?.node) return false;

        const { $from } = selection;
        const currentParent = $from.parent;
        if (!isEffectivelyEmptyTextblockNode(currentParent) || $from.depth <= 0) {
            return false;
        }

        const parentContainer = $from.node($from.depth - 1);
        const indexInContainer = $from.index($from.depth - 1);
        const previousSibling = indexInContainer > 0
            ? parentContainer.child(indexInContainer - 1)
            : null;
        const nextSibling = indexInContainer < parentContainer.childCount - 1
            ? parentContainer.child(indexInContainer + 1)
            : null;

        if (!isImageContainerNode(previousSibling) && !isImageContainerNode(nextSibling)) {
            return false;
        }

        try {
            const deleteFrom = $from.before($from.depth);
            const deleteTo = $from.after($from.depth);
            const tr = this.editor.state.tr.delete(deleteFrom, deleteTo);
            const selectionPos = Math.max(0, Math.min(deleteFrom, tr.doc.content.size));
            tr.setSelection(Selection.near(tr.doc.resolve(selectionPos), -1));
            this.editor.view.dispatch(tr.scrollIntoView());
            this.syncMarkdown();
            this.refreshLineMap();
            this.emitChange();
            return true;
        } catch {
            return false;
        }
    }

    selectImageNodeAtDocPos(pos) {
        if (typeof pos !== 'number' || !Number.isFinite(pos)) {
            return false;
        }

        try {
            this.editor.chain().setNodeSelection(pos).focus(undefined, {
                scrollIntoView: false
            }).run();
            return this.editor.state.selection?.node?.type?.name === 'image';
        } catch {
            return false;
        }
    }

    moveCursorToEndOfNode(node, startPos) {
        if (!node || typeof startPos !== 'number' || !Number.isFinite(startPos)) {
            return false;
        }

        try {
            const targetPos = startPos + Math.max(node.nodeSize - 1, 1);
            this.editor.chain().setTextSelection(targetPos).focus(undefined, {
                scrollIntoView: false
            }).run();
            return this.editor.state.selection?.empty === true;
        } catch {
            return false;
        }
    }

    focusEndWithoutScroll() {
        this.editor.commands.focus('end', {
            scrollIntoView: false
        });
    }

    updateOptions(options = {}) {
        if (options.fontFamily) {
            this.host.style.setProperty('--wysiwyg-editor-font-family', options.fontFamily);
        }

        if (options.fontSize) {
            this.host.style.setProperty('--wysiwyg-editor-font-size', `${options.fontSize}px`);
        }
    }

    setEditable(editable) {
        const isEditable = Boolean(editable);
        this.editor.setEditable(isEditable);
        this.host.classList.toggle('is-readonly', !isEditable);
    }

    setAttachmentInteractionHandlers(handlers = {}) {
        this.attachmentInteractionHandlers = {
            onOpen: typeof handlers.onOpen === 'function' ? handlers.onOpen : null,
            onPreview: typeof handlers.onPreview === 'function' ? handlers.onPreview : null,
            onContextMenu: typeof handlers.onContextMenu === 'function' ? handlers.onContextMenu : null
        };
    }

    setImageInteractionHandlers(handlers = {}) {
        this.imageInteractionHandlers = {
            onSelect: typeof handlers.onSelect === 'function' ? handlers.onSelect : null,
            onOpen: typeof handlers.onOpen === 'function' ? handlers.onOpen : null,
            onContextMenu: typeof handlers.onContextMenu === 'function' ? handlers.onContextMenu : null
        };
    }

    setLinkInteractionHandlers(handlers = {}) {
        this.linkInteractionHandlers = {
            onOpen: typeof handlers.onOpen === 'function' ? handlers.onOpen : null,
            onContextMenu: typeof handlers.onContextMenu === 'function' ? handlers.onContextMenu : null
        };
    }

    setDeleteInteractionHandlers(handlers = {}) {
        this.deleteInteractionHandlers = {
            onBeforeDelete: typeof handlers.onBeforeDelete === 'function' ? handlers.onBeforeDelete : null,
            onAfterDelete: typeof handlers.onAfterDelete === 'function' ? handlers.onAfterDelete : null
        };
    }

    setTaskInteractionHandlers(handlers = {}) {
        this.taskInteractionHandlers = {
            onCheckedChange: typeof handlers.onCheckedChange === 'function' ? handlers.onCheckedChange : null
        };
        if (this.editor) {
            this.editor.kangarooTaskInteractionHandlers = this.taskInteractionHandlers;
        }
    }

    onDidChangeModelContent(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    insertText(text) {
        if (!text) return;
        this.editor.chain().focus().insertContent(text).run();
    }

    insertPlainText(text) {
        return insertPlainTextIntoEditor(this, text);
    }

    insertMarkdown(markdown) {
        if (!markdown) return;
        const didInsert = insertMarkdownWithImageFallback(this, markdown, { scrollIntoView: false });
        this.normalizeTaskHeadingNodesFromText();
        this.syncMarkdown();
        this.refreshLineMap();
        this.emitChange();
        return didInsert;
    }

    insertHtml(html) {
        if (!html) return false;
        return this.editor.chain().focus().insertContent(html).run();
    }

    insertSliceJson(sliceJson) {
        if (!sliceJson) return false;

        try {
            const slice = mediaSliceFromJson(this.editor.state.schema, sliceJson);
            const tr = this.editor.state.tr.replaceSelection(slice);
            this.editor.view.dispatch(tr);
            this.focus();
            return true;
        } catch {
            return false;
        }
    }

    insertImage(src, options = {}) {
        if (typeof this.editor.commands.insertKangarooImage === 'function') {
            return this.editor.commands.insertKangarooImage(src, options);
        }

        const targetSrc = String(src || '').trim();
        if (!targetSrc) return false;
        const { updateSelection = true } = options;

        const chain = this.editor.chain().insertContent({
            type: 'image',
            attrs: {
                src: targetSrc,
                alt: options.alt || 'image',
                title: options.title || null
            }
        }, {
            updateSelection
        });

        if (options.insertTrailingParagraph) {
            chain.enter();
        }

        return chain.run();
    }

    insertLink(label, href, options = {}) {
        if (typeof this.editor.commands.insertKangarooLink === 'function') {
            return this.editor.commands.insertKangarooLink(label, href, options);
        }

        const displayLabel = String(label || '').trim();
        const targetHref = String(href || '').trim();
        const { insertTrailingParagraph = true } = options;

        if (!displayLabel || !targetHref) {
            return false;
        }

        const content = {
            type: 'text',
            text: displayLabel,
            marks: [{
                type: 'link',
                attrs: {
                    href: targetHref,
                    title: null
                }
            }]
        };

        const chain = this.editor.chain().focus().insertContent(content);

        if (insertTrailingParagraph) {
            chain.enter();
        }

        return chain.run();
    }

    insertAttachmentLink(relativePath, options = {}) {
        if (typeof this.editor.commands.insertAttachmentLink === 'function') {
            return this.editor.commands.insertAttachmentLink(relativePath, options);
        }

        const normalizedRelativePath = normalizeLinkHref(relativePath);
        if (!normalizedRelativePath) {
            return false;
        }

        const label = decodeLinkLabelFromHref(normalizedRelativePath);
        return this.insertLink(label, normalizedRelativePath, options);
    }

    insertVideoAttachment(relativePath, options = {}) {
        if (typeof this.editor.commands.insertVideoAttachment === 'function') {
            return this.editor.commands.insertVideoAttachment(relativePath, options);
        }

        return this.insertAttachmentLink(relativePath, options);
    }

    insertPdfAttachment(relativePath, options = {}) {
        if (typeof this.editor.commands.insertPdfAttachment === 'function') {
            return this.editor.commands.insertPdfAttachment(relativePath, options);
        }

        return this.insertAttachmentLink(relativePath, options);
    }

    insertAbsolutePathLink(absolutePath, options = {}) {
        if (typeof this.editor.commands.insertAbsolutePathLink === 'function') {
            return this.editor.commands.insertAbsolutePathLink(absolutePath, options);
        }

        const normalizedPath = String(absolutePath || '').trim();
        if (!normalizedPath) {
            return false;
        }

        const href = pathToFileURL(normalizedPath).href;
        return this.insertLink(normalizedPath, href, options);
    }

    getTaskItemContext() {
        const { $from } = this.editor.state.selection;
        for (let depth = $from.depth; depth >= 0; depth--) {
            const node = $from.node(depth);
            if (node?.type?.name === 'taskItem') {
                return {
                    depth,
                    node,
                    pos: $from.before(depth)
                };
            }
        }

        return null;
    }

    setTaskItemHeadingLevel(level) {
        const taskContext = this.getTaskItemContext();
        if (!taskContext?.node) {
            return false;
        }
        const requestedLevel = clampNumber(Number(level || 0), 0, 6);
        const currentHeadingLevel = clampNumber(Number(taskContext.node.attrs?.headingLevel || 0), 0, 6);
        const nextHeadingLevel = currentHeadingLevel === requestedLevel ? 0 : requestedLevel;
        return this.applyTaskItemHeadingLevel(nextHeadingLevel);
    }

    applyTaskItemHeadingLevel(level) {
        const taskContext = this.getTaskItemContext();
        if (!taskContext?.node) {
            return false;
        }

        const nextHeadingLevel = clampNumber(Number(level || 0), 0, 6);
        const firstTextblock = findFirstTextblockInNode(taskContext.node, taskContext.pos);
        if (!firstTextblock?.node) {
            return false;
        }

        const textblockNode = firstTextblock.node;
        const currentText = String(textblockNode.textContent || '');
        const parsedHeading = parseTaskHeadingText(currentText);
        const nextText = parsedHeading ? parsedHeading.text : currentText;
        const currentHeadingLevel = clampNumber(Number(taskContext.node.attrs?.headingLevel || 0), 0, 6);
        const needsTextUpdate = nextText !== currentText;
        const needsHeadingLevelUpdate = currentHeadingLevel !== nextHeadingLevel;
        const paragraphType = this.editor.state.schema.nodes.paragraph;
        const needsParagraphConversion = paragraphType && textblockNode.type?.name !== 'paragraph';

        if (!needsTextUpdate && !needsHeadingLevelUpdate && !needsParagraphConversion) {
            return true;
        }

        let tr = this.editor.state.tr;
        if (needsHeadingLevelUpdate) {
            tr = tr.setNodeMarkup(taskContext.pos, undefined, {
                ...taskContext.node.attrs,
                headingLevel: nextHeadingLevel
            });
        }
        if (needsParagraphConversion) {
            tr = tr.setNodeMarkup(firstTextblock.pos, paragraphType, {});
        }
        if (needsTextUpdate) {
            const textFrom = firstTextblock.pos + 1;
            const textTo = textFrom + textblockNode.content.size;
            tr = tr.insertText(nextText, textFrom, textTo);
        }

        this.editor.view.dispatch(tr);
        return true;
    }

    toggleHeading(level) {
        if (Number(level) === 0) {
            if (this.getTaskItemContext()?.node) return this.applyTaskItemHeadingLevel(0);
            return this.editor.chain().focus(undefined, { scrollIntoView: false }).setParagraph().run();
        }
        const taskContext = this.getTaskItemContext();
        if (taskContext?.node) {
            const requestedLevel = clampNumber(Number(level || 0), 0, 6);
            const currentHeadingLevel = clampNumber(Number(taskContext.node.attrs?.headingLevel || 0), 0, 6);
            const nextHeadingLevel = currentHeadingLevel === requestedLevel ? 0 : requestedLevel;
            return this.applyTaskItemHeadingLevel(nextHeadingLevel);
        }

        return this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).toggleHeading({ level: clampNumber(Number(level), 1, 6) }).run();
    }

    toggleBulletList() {
        return this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).toggleBulletList().run();
    }

    toggleOrderedList() {
        return this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).toggleOrderedList().run();
    }

    toggleBlockquote() {
        return this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).toggleBlockquote().run();
    }

    toggleInlineMath() {
        return toggleUnifiedInlineMath(this.editor);
    }

    toggleBlockMath() {
        return toggleUnifiedBlockMath(this.editor);
    }

    toggleCodeBlock() {
        return toggleUnifiedCodeBlock(this.editor);
    }

    toggleTaskList() {
        return this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).toggleTaskList().run();
    }

    toggleBold() {
        const selectionEmpty = this.editor.state.selection.empty;
        if (selectionEmpty) {
            return false;
        }

        const selectionEnd = this.editor.state.selection.to;
        const didRun = this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).toggleBold().run();

        if (didRun) {
            this.editor.chain().focus(undefined, {
                scrollIntoView: false
            }).setTextSelection(selectionEnd).unsetBold().run();
            this.editor.view.dispatch(this.editor.state.tr.setStoredMarks([]));
        }

        return didRun;
    }

    setTextColor(color) {
        const normalized = normalizeColor(color);
        const chain = this.editor.chain().focus(undefined, { scrollIntoView: false });
        return normalized ? chain.setMark('textColor', { color: normalized }).run() : chain.unsetMark('textColor').run();
    }

    setTextHighlight(color) {
        const normalized = normalizeColor(color);
        const chain = this.editor.chain().focus(undefined, { scrollIntoView: false });
        return normalized ? chain.setMark('textHighlight', { color: normalized }).run() : chain.unsetMark('textHighlight').run();
    }

    toggleUnderline() {
        const selectionEmpty = this.editor.state.selection.empty;
        if (selectionEmpty) {
            return false;
        }

        const selectionEnd = this.editor.state.selection.to;
        const didRun = this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).toggleUnderline().run();

        if (didRun) {
            this.editor.chain().focus(undefined, {
                scrollIntoView: false
            }).setTextSelection(selectionEnd).unsetUnderline().run();
            this.editor.view.dispatch(this.editor.state.tr.setStoredMarks([]));
        }

        return didRun;
    }

    toggleStrike() {
        const selectionEmpty = this.editor.state.selection.empty;
        if (selectionEmpty) {
            return false;
        }

        const selectionEnd = this.editor.state.selection.to;
        const didRun = this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).toggleStrike().run();

        if (didRun) {
            this.editor.chain().focus(undefined, {
                scrollIntoView: false
            }).setTextSelection(selectionEnd).unsetStrike().run();
            this.editor.view.dispatch(this.editor.state.tr.setStoredMarks([]));
        }

        return didRun;
    }

    canConvertSelectedTextToLink() {
        return Boolean(getPlainTextLinkSelection(this.editor));
    }

    convertSelectedTextToLink() {
        return convertPlainTextSelectionToLink(this.editor);
    }

    undo() {
        return this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).undo().run();
    }

    redo() {
        return this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).redo().run();
    }

    getToolbarState() {
        const taskContext = this.getTaskItemContext();
        const selectedMathBlocks = getSelectedMathBlockRange(this.editor.state)?.blocks || [];
        return {
            canUndo: false,
            canRedo: false,
            headingLevel: taskContext
                ? clampNumber(Number(taskContext.node?.attrs?.headingLevel || 0), 0, 6)
                : ([1, 2, 3, 4, 5, 6].find((candidateLevel) => this.editor.isActive('heading', { level: candidateLevel })) || 0),
            bulletList: this.editor.isActive('bulletList'),
            orderedList: this.editor.isActive('orderedList'),
            blockquote: this.editor.isActive('blockquote'),
            inlineMath: Boolean(getSelectedInlineMathNode(this.editor.state.selection)),
            blockMath: selectedMathBlocks.length > 0 && selectedMathBlocks.every(({ node }) => node.type.name === 'kangarooBlockMath'),
            canToggleInlineMath: canToggleUnifiedInlineMath(this.editor),
            canToggleBlockMath: canToggleUnifiedBlockMath(this.editor, selectedMathBlocks),
            codeBlock: this.editor.isActive('codeBlock'),
            table: getTableState(this.editor),
            canInsertTable: canInsertTable(this.editor),
            taskList: this.editor.isActive('taskList'),
            bold: this.editor.isActive('bold'),
            underline: this.editor.isActive('underline'),
            strike: this.editor.isActive('strike'),
            canConvertSelectionToLink: this.canConvertSelectedTextToLink()
        };
    }

    handleTrailingBlankAreaClick(event) {
        const targetElement = getEventTargetElement(event.target);
        if (!targetElement) return false;
        if (targetElement.closest('[data-resize-container][data-node="image"]')) return false;
        if (targetElement.closest('a.kangaroo-link')) return false;
        if (targetElement.closest('[data-kangaroo-attachment]')) return false;

        const proseMirror = this.root.querySelector('.ProseMirror');
        if (!proseMirror) return false;
        if (targetElement !== this.host && targetElement !== this.root && targetElement !== proseMirror) {
            return false;
        }

        const contentBottom = this.getEditorContentBottom();
        if (!Number.isFinite(contentBottom) || event.clientY <= contentBottom + 6) {
            return false;
        }

        this.placeCursorOnTrailingBlankLine();
        return true;
    }

    handleLeadingAssetBlankAreaClick(event) {
        const targetElement = getEventTargetElement(event.target);
        if (!targetElement) return false;
        if (targetElement.closest('input, textarea, button, select, [contenteditable="false"]')) return false;

        const hit = getAssetWhitespaceEdgeHitAtPoint(this.editor, event.clientX, event.clientY);
        if (!hit || hit.side !== 'before') {
            return false;
        }

        this.clearCustomSelections();
        return placeCursorNearBlockNode(this.editor, hit.pos, hit.node, 'before');
    }

    getEditorContentBottom() {
        const proseMirror = this.root.querySelector('.ProseMirror');
        if (!proseMirror) return NaN;

        const lastChild = Array.from(proseMirror.children).reverse().find((node) => node instanceof HTMLElement);
        if (!lastChild) {
            return proseMirror.getBoundingClientRect().top;
        }

        return lastChild.getBoundingClientRect().bottom;
    }

    placeCursorOnTrailingBlankLine() {
        const { doc } = this.editor.state;
        const lastNode = doc.lastChild;
        const docEnd = doc.content.size;

        if (lastNode?.type?.name === 'paragraph' && !String(lastNode.textContent || '').trim()) {
            this.focusEndWithoutScroll();
            return;
        }

        this.editor.chain()
            .focus('end', { scrollIntoView: false })
            .insertContent({ type: 'paragraph' })
            .run();

        this.focusEndWithoutScroll();
    }

    getCurrentTextblockContext() {
        const { selection } = this.editor.state;
        const { $from } = selection;

        for (let depth = $from.depth; depth > 0; depth--) {
            const node = $from.node(depth);
            if (!node?.isTextblock) continue;

            let insideTask = false;
            for (let parentDepth = depth; parentDepth >= 0; parentDepth--) {
                if ($from.node(parentDepth)?.type?.name === 'taskItem') {
                    insideTask = true;
                    break;
                }
            }

            return {
                depth,
                node,
                from: $from.before(depth),
                to: $from.after(depth),
                text: String(node.textContent || ''),
                isEmpty: !String(node.textContent || '').trim(),
                insideTask
            };
        }

        return null;
    }

    getSelectionLineRange() {
        const { from, to, empty } = this.editor.state.selection;
        const anchorLine = this.resolveLineFromPos(from)
            || this.getAnchorLineFromCursor();
        const effectiveTo = empty ? to : Math.max(from, to - 1);
        const focusLine = this.resolveLineFromPos(effectiveTo)
            || anchorLine;

        return {
            startLine: Math.min(anchorLine, focusLine),
            endLine: Math.max(anchorLine, focusLine)
        };
    }

    getTextblockOrderAtPos(pos) {
        if (typeof pos !== 'number') return null;

        let order = 0;
        let match = null;
        this.editor.state.doc.descendants((node, nodePos) => {
            if (!node?.isTextblock) {
                return true;
            }

            const from = nodePos + 1;
            const to = nodePos + Math.max(node.nodeSize - 1, 1);
            if (pos >= from && pos <= to) {
                match = order;
                return false;
            }

            order += 1;
            return true;
        });

        return match;
    }

    getCurrentTextblockOrder() {
        return this.getTextblockOrderAtPos(this.editor.state.selection.from);
    }

    jumpToTextblockOrder(order) {
        if (!Number.isInteger(order) || order < 0) {
            return false;
        }

        let currentOrder = 0;
        let targetPos = null;
        this.editor.state.doc.descendants((node, nodePos) => {
            if (!node?.isTextblock) {
                return true;
            }

            if (currentOrder === order) {
                targetPos = nodePos + 1;
                return false;
            }

            currentOrder += 1;
            return true;
        });

        if (typeof targetPos !== 'number') {
            return false;
        }

        this.editor.chain().focus().setTextSelection(targetPos).run();
        this.scrollPositionIntoView(targetPos);
        return true;
    }

    getLineText(lineNumber) {
        return this.currentMarkdown.split('\n')[lineNumber - 1] || '';
    }

    getTaskKindIndexForLine(lineNumber, markdown = this.currentMarkdown) {
        const lines = String(markdown || '').split('\n');
        let taskIndex = 0;

        for (let index = 0; index < lines.length; index++) {
            const isTaskLine = /^(\s*)([-+*])\s+\[([ xX])\]\s*(.*)$/.test(lines[index]);
            if (!isTaskLine) continue;

            if (index + 1 === lineNumber) {
                return taskIndex;
            }

            taskIndex += 1;
        }

        return null;
    }

    getSelectedTextblockEntries() {
        const { from, to } = this.editor.state.selection;
        const entries = [];
        const seen = new Set();

        this.editor.state.doc.nodesBetween(from, to, (node, pos) => {
            if (!node?.isTextblock) {
                return true;
            }

            const lineNumber = this.resolveLineFromPos(pos + 1);
            if (!lineNumber || seen.has(lineNumber)) {
                return true;
            }

            seen.add(lineNumber);
            entries.push({
                lineNumber,
                text: String(node.textContent || '')
            });
            return true;
        });

        return entries.sort((a, b) => a.lineNumber - b.lineNumber);
    }

    getSelectedTextblockLineNumbers() {
        return this.getSelectedTextblockEntries().map((entry) => entry.lineNumber);
    }

    focusTaskLine(lineNumber) {
        if (!Number.isInteger(lineNumber) || lineNumber <= 0) {
            return false;
        }

        let targetPos = null;
        this.editor.state.doc.descendants((node, pos) => {
            if (node?.type?.name !== 'taskItem') {
                return true;
            }

            const firstTextblock = findFirstTextblockInNode(node, pos);
            if (!firstTextblock) {
                return true;
            }

            const resolvedLine = this.resolveLineFromPos(firstTextblock.pos);
            if (resolvedLine !== lineNumber) {
                return true;
            }

            targetPos = pos;
            return false;
        });

        if (typeof targetPos !== 'number') {
            return false;
        }

        setSelectionNearPosition(this.editor, targetPos, -1);
        this.scrollPositionIntoView(targetPos);
        return true;
    }

    focusTaskByKindIndex(kindIndex) {
        return this.focusBlockByKindIndex('task', kindIndex);
    }

    focusTaskAtLine(lineNumber) {
        if (!Number.isInteger(lineNumber) || lineNumber <= 0) {
            return false;
        }

        const block = this.lineBlocks.find((entry) => (
            entry.kind === 'task'
            && entry.lineNumber === lineNumber
        ));
        if (!block) {
            return false;
        }

        const position = this.getEditorPositionForBlock(block);
        if (typeof position !== 'number') {
            return false;
        }

        return this.focusBlockByKindIndex('task', block.kindIndex, {
            lineNumber,
            preferredText: block.displayText || block.normalizedText || '',
            preferredKind: 'task'
        });
    }

    focusTextLine(lineNumber) {
        if (!Number.isInteger(lineNumber) || lineNumber <= 0) {
            return false;
        }

        const block = this.lineBlocks.find((entry) => (
            entry.kind === 'text'
            && entry.lineNumber === lineNumber
            && entry.isTextblock
        ));
        if (!block) {
            return false;
        }

        const position = this.getEditorPositionForBlock(block);
        if (typeof position !== 'number') {
            return false;
        }

        this.editor.chain().focus().setTextSelection(position).run();
        this.scrollPositionIntoView(position);
        return true;
    }

    scheduleFocusTextLine(lineNumber) {
        const tryFocus = () => {
            if (this.focusTextLine(lineNumber)) {
                return true;
            }

            this.jumpToLine(lineNumber, {
                preferredKind: 'text',
                preferredText: ''
            });
            return true;
        };

        if (tryFocus()) {
            return;
        }

        window.requestAnimationFrame(() => {
            tryFocus();
        });
    }

    scheduleFocusTaskLine(lineNumber) {
        const tryFocus = () => {
            if (this.focusTaskLine(lineNumber)) {
                return true;
            }

            this.jumpToLine(lineNumber, {
                preferredKind: 'task',
                preferredText: ''
            });
            return true;
        };

        if (tryFocus()) {
            return;
        }

        window.requestAnimationFrame(() => {
            if (tryFocus()) {
                return;
            }

            window.setTimeout(() => {
                tryFocus();
            }, 120);
        });
    }

    scheduleFocusTaskByKindIndex(kindIndex, fallbackLineNumber = null) {
        const tryFocus = () => {
            if (this.focusTaskByKindIndex(kindIndex)) {
                return true;
            }

            if (Number.isInteger(fallbackLineNumber) && fallbackLineNumber > 0) {
                if (this.focusTaskAtLine(fallbackLineNumber) || this.focusTaskLine(fallbackLineNumber)) {
                    return true;
                }

                this.jumpToLine(fallbackLineNumber, {
                    preferredKind: 'task',
                    preferredText: ''
                });
                return true;
            }

            return false;
        };

        if (tryFocus()) {
            return;
        }

        window.requestAnimationFrame(() => {
            tryFocus();
        });
    }

    handleTaskItemEnter(taskItemName = 'taskItem') {
        const { state } = this.editor;
        const { selection } = state;
        if (!selection?.empty) {
            return false;
        }

        const taskContext = findTaskItemSelectionContext(state, taskItemName);
        if (!taskContext) {
            return false;
        }

        const firstTextblock = findFirstTextblockInNode(taskContext.node, taskContext.pos);
        if (!firstTextblock?.node) {
            return false;
        }

        const textblockNode = firstTextblock.node;
        const isCursorAtEnd = selection.$from.parent === textblockNode
            ? selection.$from.parentOffset >= textblockNode.content.size
            : false;

        if (!isCursorAtEnd) {
            return false;
        }

        const taskText = String(textblockNode.textContent || '');
        const visibleText = stripTaskCompletionTimestamp(taskText)
            .replace(/^#{1,6}(?:\s+|$)/, '')
            .trim();
        if (!visibleText) {
            return this.exitEmptyTaskItem(taskContext);
        }

        const didInsert = this.insertTaskSuccessor(taskContext);
        if (!didInsert) {
            return false;
        }

        return true;
    }

    normalizeTaskItemHeadingStructure(taskContext, firstTextblock, headingLevel) {
        return false;
    }

    insertTaskSuccessor(taskContext) {
        if (!taskContext?.node || taskContext.node.type?.name !== 'taskItem') {
            return false;
        }

        const { state } = this.editor;
        const taskItemType = taskContext.node.type;
        const paragraphType = state.schema.nodes.paragraph;
        if (!taskItemType || !paragraphType) {
            return false;
        }

        const insertPos = taskContext.pos + taskContext.node.nodeSize;
        let tr = state.tr;
        const nextTaskNode = taskItemType.create(
            {
                ...taskContext.node.attrs,
                checked: false,
                completedAt: null
            },
            [paragraphType.create()]
        );

        tr = tr.insert(insertPos, nextTaskNode);
        const insertedTaskPos = tr.doc.resolve(insertPos);
        const insertedTaskNode = insertedTaskPos.nodeAfter || insertedTaskPos.nodeBefore || null;
        const firstTextblock = insertedTaskNode
            ? findFirstTextblockInNode(insertedTaskNode, insertPos)
            : null;
        const selectionPos = firstTextblock
            ? clampNumber(firstTextblock.pos + 1, 1, tr.doc.content.size)
            : clampNumber(insertPos + 2, 1, tr.doc.content.size);
        tr = tr.setSelection(Selection.near(tr.doc.resolve(selectionPos), 1));
        this.editor.view.dispatch(tr.scrollIntoView());
        return true;
    }

    insertParagraphAfterTaskItem(taskContext) {
        if (!taskContext?.node || taskContext.node.type?.name !== 'taskItem') {
            return false;
        }

        const { state } = this.editor;
        const { selection } = state;
        const { $from } = selection;
        const paragraphType = state.schema.nodes.paragraph;
        if (!paragraphType) {
            return false;
        }

        let taskListDepth = null;
        for (let depth = taskContext.depth - 1; depth >= 0; depth--) {
            if ($from.node(depth)?.type?.name === 'taskList') {
                taskListDepth = depth;
                break;
            }
        }

        if (!Number.isInteger(taskListDepth) || taskListDepth < 0) {
            return false;
        }

        const taskListNode = $from.node(taskListDepth);
        const taskListPos = $from.before(taskListDepth);
        const taskItemIndex = $from.index(taskListDepth);
        const taskListType = taskListNode.type;

        const beforeItems = [];
        const afterItems = [];
        taskListNode.forEach((child, _offset, index) => {
            if (index <= taskItemIndex) {
                beforeItems.push(child);
            } else {
                afterItems.push(child);
            }
        });

        const replacementNodes = [];
        let paragraphPos = taskListPos;

        if (beforeItems.length) {
            const beforeList = taskListType.create(taskListNode.attrs, Fragment.fromArray(beforeItems));
            replacementNodes.push(beforeList);
            paragraphPos += beforeList.nodeSize;
        }

        replacementNodes.push(paragraphType.create());

        if (afterItems.length) {
            const afterList = taskListType.create(taskListNode.attrs, Fragment.fromArray(afterItems));
            replacementNodes.push(afterList);
        }

        let tr = state.tr.replaceWith(
            taskListPos,
            taskListPos + taskListNode.nodeSize,
            Fragment.fromArray(replacementNodes)
        );
        tr = tr.setSelection(
            TextSelection.create(tr.doc, Math.min(paragraphPos + 1, tr.doc.content.size))
        );
        this.editor.view.dispatch(tr.scrollIntoView());
        return true;
    }

    applyHeadingLevelToSplitTasks(headingLevel) {
        return false;
    }

    exitEmptyTaskItem(taskContext) {
        if (!taskContext?.node || taskContext.node.type?.name !== 'taskItem') {
            return false;
        }

        if (!isTaskItemEffectivelyEmpty(taskContext.node)) {
            return false;
        }

        const { state } = this.editor;
        const { selection } = state;
        const { $from } = selection;

        let taskListDepth = null;
        for (let depth = taskContext.depth - 1; depth >= 0; depth--) {
            if ($from.node(depth)?.type?.name === 'taskList') {
                taskListDepth = depth;
                break;
            }
        }

        if (!Number.isInteger(taskListDepth) || taskListDepth < 0) {
            return false;
        }

        const taskListNode = $from.node(taskListDepth);
        const taskListPos = $from.before(taskListDepth);
        const taskItemIndex = $from.index(taskListDepth);
        const paragraphType = state.schema.nodes.paragraph;
        if (!paragraphType) {
            return false;
        }

        const beforeItems = [];
        const afterItems = [];
        taskListNode.forEach((child, _offset, index) => {
            if (index < taskItemIndex) {
                beforeItems.push(child);
            } else if (index > taskItemIndex) {
                afterItems.push(child);
            }
        });

        const replacementNodes = [];
        const taskListType = taskListNode.type;
        let paragraphPos = taskListPos;

        if (beforeItems.length) {
            const beforeList = taskListType.create(taskListNode.attrs, Fragment.fromArray(beforeItems));
            replacementNodes.push(beforeList);
            paragraphPos += beforeList.nodeSize;
        }

        replacementNodes.push(paragraphType.create());

        if (afterItems.length) {
            const afterList = taskListType.create(taskListNode.attrs, Fragment.fromArray(afterItems));
            replacementNodes.push(afterList);
        }

        let tr = state.tr.replaceWith(
            taskListPos,
            taskListPos + taskListNode.nodeSize,
            Fragment.fromArray(replacementNodes)
        );
        tr = tr.setSelection(
            TextSelection.create(tr.doc, Math.min(paragraphPos + 1, tr.doc.content.size))
        );
        this.editor.view.dispatch(tr.scrollIntoView());
        return true;
    }

    handleEmptyParagraphEnter() {
        const { state } = this.editor;
        const { selection } = state;
        if (!selection?.empty) {
            return false;
        }

        const { $from } = selection;
        const parent = $from?.parent;
        if (parent?.type?.name !== 'paragraph') {
            return false;
        }

        for (let depth = $from.depth; depth >= 0; depth--) {
            const ancestor = $from.node(depth);
            if (ancestor?.type?.name === 'taskItem' || ancestor?.type?.name === 'heading') {
                return false;
            }
        }

        if (String(parent.textContent || '').trim()) {
            return false;
        }

        const paragraphDepth = $from.depth;
        const paragraphPos = $from.before(paragraphDepth);
        const insertPos = $from.after(paragraphDepth);
        const paragraphType = state.schema.nodes.paragraph;
        if (!paragraphType) {
            return false;
        }

        let tr = state.tr.insert(insertPos, paragraphType.create());
        tr = tr.setSelection(TextSelection.create(tr.doc, Math.min(insertPos + 1, tr.doc.content.size)));
        this.editor.view.dispatch(tr.scrollIntoView());
        return true;
    }

    replaceLines(startLine, endLine, newLines, options = {}) {
        const textblockOrder = Number.isInteger(options.textblockOrder)
            ? options.textblockOrder
            : this.getCurrentTextblockOrder();
        const restoreByTextblockOrder = options.restoreByTextblockOrder !== false;
        const preserveViewport = Boolean(options.preserveViewport);
        const restoreCursorAtLineEnd = Boolean(options.restoreCursorAtLineEnd);
        const lines = this.currentMarkdown.split('\n');
        const nextLines = [
            ...lines.slice(0, Math.max(startLine - 1, 0)),
            ...newLines,
            ...lines.slice(endLine)
        ];

        let nextMarkdown = nextLines.join('\n');
        if (this.currentMarkdown.endsWith('\n') && !nextMarkdown.endsWith('\n')) {
            nextMarkdown += '\n';
        }

        this.setValue(nextMarkdown, {
            emitChange: true,
            preserveSelection: preserveViewport && !restoreCursorAtLineEnd,
            preserveViewport
        });
        if (restoreCursorAtLineEnd) {
            this.refreshLineMap();
            if (this.focusLineEnd(startLine, {
                preferredText: options.preferredText ?? newLines[0] ?? '',
                preferredKind: options.preferredKind
            })) {
                return;
            }
        }
        if (preserveViewport) {
            return;
        }
        if (restoreByTextblockOrder && this.jumpToTextblockOrder(textblockOrder)) {
            return;
        }

        if (options.preferredKind === 'task') {
            const taskKindIndex = this.getTaskKindIndexForLine(startLine, nextMarkdown);
            if (Number.isInteger(taskKindIndex)) {
                this.jumpToAnchor('task', taskKindIndex, {
                    lineNumber: startLine,
                    preferredKind: 'task'
                });
                return;
            }
        }

        this.jumpToLine(startLine, {
            preferredText: options.preferredText ?? newLines[0] ?? '',
            preferredKind: options.preferredKind
        });
    }

    replaceSpecificLines(lineNumbers, getNextLine, options = {}) {
        const textblockOrder = Number.isInteger(options.textblockOrder)
            ? options.textblockOrder
            : this.getCurrentTextblockOrder();
        const restoreByTextblockOrder = options.restoreByTextblockOrder !== false;
        const preserveViewport = Boolean(options.preserveViewport);
        const uniqueLines = Array.from(new Set(lineNumbers.filter(Boolean))).sort((a, b) => a - b);
        if (!uniqueLines.length) {
            return false;
        }

        const lines = this.currentMarkdown.split('\n');
        let firstReplacement = '';
        for (const lineNumber of uniqueLines) {
            const index = lineNumber - 1;
            if (index < 0 || index >= lines.length) continue;
            const nextLine = getNextLine(lines[index], lineNumber);
            lines[index] = nextLine;
            if (!firstReplacement) {
                firstReplacement = nextLine;
            }
        }

        let nextMarkdown = stripTaskCompletionTimestampsFromMarkdown(lines.join('\n'));
        if (this.currentMarkdown.endsWith('\n') && !nextMarkdown.endsWith('\n')) {
            nextMarkdown += '\n';
        }

        this.setValue(nextMarkdown, {
            emitChange: true,
            preserveSelection: preserveViewport,
            preserveViewport
        });
        if (preserveViewport) {
            return true;
        }
        if (restoreByTextblockOrder && this.jumpToTextblockOrder(textblockOrder)) {
            return true;
        }

        if (options.preferredKind === 'task') {
            const taskKindIndex = this.getTaskKindIndexForLine(uniqueLines[0], nextMarkdown);
            if (Number.isInteger(taskKindIndex)) {
                this.jumpToAnchor('task', taskKindIndex, {
                    lineNumber: uniqueLines[0],
                    preferredKind: 'task'
                });
                return true;
            }
        }

        this.jumpToLine(uniqueLines[0], {
            preferredText: options.preferredText ?? firstReplacement,
            preferredKind: options.preferredKind
        });
        return true;
    }

    getAnchorLineFromCursor() {
        return this.resolveLineFromPos(this.editor.state.selection.from) || 1;
    }

    getAnchorLineFromViewport() {
        if (!this.lineBlocks.length) {
            return this.getAnchorLineFromCursor();
        }

        const hostRect = this.host.getBoundingClientRect();
        const anchorY = hostRect.top + Math.min(Math.max(this.host.clientHeight * 0.35, 40), this.host.clientHeight - 24);
        const match = this.lineBlocks.find((entry) => {
            const position = this.getEditorPositionForBlock(entry);
            if (typeof position !== 'number') return false;
            const rect = this.getCoordsForPosition(position);
            if (!rect) return false;
            return rect.bottom >= anchorY;
        });

        return match?.lineNumber || this.lineBlocks[this.lineBlocks.length - 1]?.lineNumber || 1;
    }

    jumpToLine(lineNumber, options = {}) {
        const block = this.findBlockForLine(lineNumber, options);
        if (!block) {
            this.focus();
            return;
        }

        const position = this.getEditorPositionForBlock(block);
        if (typeof position !== 'number') {
            this.focus();
            return;
        }

        setSelectionNearPosition(this.editor, position, block.kind === 'task' ? 1 : 1);
        this.scrollPositionIntoView(position);
    }

    focusLineEnd(lineNumber, options = {}) {
        const block = this.findBlockForLine(lineNumber, options);
        if (!block || typeof block.pos !== 'number') {
            return false;
        }

        const position = Math.min(block.pos + Math.max(block.nodeSize - 1, 1), this.editor.state.doc.content.size);
        if (typeof position !== 'number') {
            return false;
        }

        this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).setTextSelection(position).run();
        return true;
    }

    focusLineEnd(lineNumber, options = {}) {
        const block = this.findBlockForLine(lineNumber, options);
        if (!block || typeof block.pos !== 'number') {
            return false;
        }

        const position = Math.min(block.pos + Math.max(block.nodeSize - 1, 1), this.editor.state.doc.content.size);
        if (typeof position !== 'number') {
            return false;
        }

        this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).setTextSelection(position).run();
        return true;
    }

    focusBlockByKindIndex(kind, kindIndex, options = {}) {
        const block = this.findBlockByKindIndex(kind, kindIndex, options);
        if (!block) {
            if (Number.isInteger(options.lineNumber) && options.lineNumber > 0) {
                return this.jumpToLine(options.lineNumber, options);
            }
            return false;
        }

        const position = this.getEditorPositionForBlock(block);
        if (typeof position !== 'number') {
            return false;
        }

        if (kind === 'task') {
            const taskContext = {
                node: this.editor.state.doc.nodeAt(position),
                pos: position
            };
            if (!focusTaskBodyFromContext(this.editor, taskContext, false)) {
                setSelectionNearPosition(this.editor, position, 1);
            }
        } else if (kind === 'attachment') {
            if (!this.selectBlockByKindIndex(kind, kindIndex, { ...options, preserveSelection: true })) {
                setSelectionNearPosition(this.editor, position, 1);
            }
        } else {
            this.editor.chain().focus().setTextSelection(position).run();
        }
        if (!options.preserveScroll) {
            this.scrollPositionIntoView(position);
        }
        return true;
    }

    selectBlockByKindIndex(kind, kindIndex, options = {}) {
        if (kind === 'attachment') {
            // Rebuild the live attachment anchors before resolving the sidebar
            // index. The document can change without changing the cached
            // markdown string (for example after an external node update).
            this.refreshLineMap(true);
        }

        const block = this.findBlockByKindIndex(kind, kindIndex, options);
        if (!block) {
            return false;
        }

        const position = this.getEditorPositionForBlock(block);
        if (typeof position !== 'number') {
            return false;
        }

        if (kind === 'attachment') {
            this.clearRenderedAssetSelectionClasses();

            if (block.isLink) {
                const from = position;
                const to = Math.min(
                    position + Math.max(Number(block.nodeSize) || 1, 1),
                    this.editor.state.doc.content.size
                );
                const didSelectLink = this.selectLink({
                    from,
                    to,
                    href: block.href || block.relativePath || '',
                    text: block.displayText || '',
                    lineNumber: block.lineNumber || options.lineNumber || 1
                });
                if (!didSelectLink) {
                    return false;
                }
                this.clearRenderedAssetSelectionClasses(this.selectedLinkElement);
                if (!options.preserveScroll) {
                    this.scrollPositionIntoView(position);
                }
                return true;
            }

            const nodeDom = this.editor.view.nodeDOM(position);
            const nodeElement = nodeDom?.matches?.('[data-kangaroo-attachment], [data-kangaroo-video], [data-kangaroo-pdf]')
                ? nodeDom
                : nodeDom?.closest?.('[data-kangaroo-attachment], [data-kangaroo-video], [data-kangaroo-pdf]');
            const nodeView = nodeElement?.__kangarooAttachmentNodeView
                || nodeElement?.__kangarooVideoNodeView
                || nodeElement?.__kangarooPdfNodeView
                || null;
            const nodeType = String(block.nodeType || this.editor.state.doc.nodeAt(position)?.type?.name || '');

            if (nodeView) {
                if (nodeType === 'kangarooPdf') {
                    this.selectPdfNode(nodeView, { preserveScroll: true });
                } else if (nodeType === 'kangarooVideo') {
                    this.selectVideoNode(nodeView, { preserveScroll: true });
                } else {
                    this.selectAttachmentNode(nodeView, { preserveScroll: true });
                }
            } else {
                const didSelectNode = this.editor.chain().focus(undefined, {
                    scrollIntoView: false
                }).setNodeSelection(position).run();
                if (!didSelectNode) {
                    setSelectionNearPosition(this.editor, position, 1);
                }
            }
            if (!options.preserveScroll) {
                this.scrollPositionIntoView(position);
            }
            return true;
        }

        return this.focusBlockByKindIndex(kind, kindIndex, options);
    }

    jumpToAnchor(kind, kindIndex, options = {}) {
        if (kind === 'attachment') {
            return this.selectBlockByKindIndex(kind, kindIndex, options);
        }
        return this.focusBlockByKindIndex(kind, kindIndex, options);
    }

    highlightLine(lineNumber) {
        if (this.activeHighlightElement) {
            this.activeHighlightElement.classList.remove('wysiwyg-active-block');
        }

        const selectedAssetNodeView = this.selectedAttachmentNodeView
            || this.selectedPdfNodeView
            || this.selectedVideoNodeView;
        const selectionNodeType = String(this.editor?.state?.selection?.node?.type?.name || '');
        const selectionNodePosition = Number.isInteger(this.editor?.state?.selection?.from)
            ? this.editor.state.selection.from
            : null;
        const selectedAssetDom = selectionNodePosition != null
            && (selectionNodeType === 'kangarooAttachment'
                || selectionNodeType === 'kangarooVideo'
                || selectionNodeType === 'kangarooPdf')
            ? this.editor.view.nodeDOM(selectionNodePosition)
            : null;
        const selectedLinkDom = this.selectedLinkElement
            || (this.selectedLinkInfo?.from != null
                ? this.findLinkElementAtPosition(this.selectedLinkInfo.from)
                : null);
        const selectedAssetElement = selectedAssetNodeView?.getDom?.()
            || selectedAssetDom
            || selectedLinkDom
            || null;

        let blockNode = selectedAssetElement;
        if (!blockNode) {
            const block = this.findBlockForLine(lineNumber);
            if (!block) return;

            const position = this.getEditorPositionForBlock(block);
            blockNode = this.getHighlightNodeForPosition(position);
        }
        if (!blockNode) return;

        this.activeHighlightElement = blockNode;
        blockNode.classList.add('wysiwyg-active-block');

        if (this.clearHighlightTimer) {
            window.clearTimeout(this.clearHighlightTimer);
        }

        this.clearHighlightTimer = window.setTimeout(() => {
            if (this.activeHighlightElement) {
                this.activeHighlightElement.classList.remove('wysiwyg-active-block');
            }
            this.activeHighlightElement = null;
        }, 1200);
    }

    getRootElement() {
        return this.host;
    }

    setBundlePath(bundlePath) {
        const nextBundlePath = bundlePath ? path.resolve(String(bundlePath)) : null;
        if (this.bundlePath === nextBundlePath) {
            return;
        }

        this.bundlePath = nextBundlePath;
        this.refreshImages(true);
        this.refreshLinkDomState();
    }

    getModel() {
        return {
            getPositionAt: (offset) => getPositionAtOffset(this.currentMarkdown, offset)
        };
    }

    getSearchTargets() {
        return [
            ...this.docKindAnchors.heading,
            ...this.docKindAnchors.task,
            ...this.docKindAnchors.attachment,
            ...this.lineBlocks.filter((entry) => !entry.kind || !this.kindAnchors[entry.kind])
        ]
            .filter((entry) => entry.displayText)
            .map((entry) => ({
                lineNumber: entry.lineNumber,
                text: entry.displayText,
                kind: entry.kind || '',
                kindIndex: Number.isInteger(entry.kindIndex) ? entry.kindIndex : null
            }));
    }

    getOutlineEntries() {
        if (this.lastLineMapMarkdown !== this.currentMarkdown) {
            // Outline data comes from the cached line map, so rebuild it on demand when markdown changed.
            this.refreshLineMap();
        }

        return [
            ...this.docKindAnchors.heading.map((entry) => ({
                kind: 'heading',
                kindIndex: Number.isInteger(entry.kindIndex) ? entry.kindIndex : null,
                level: clampNumber(Number(entry.level || 0), 1, 6),
                lineNumber: Number.isInteger(entry.lineNumber) ? entry.lineNumber : 1,
                text: String(entry.displayText || '').trim(),
                stableId: String(entry.stableId || '').trim() || null,
                pos: Number.isInteger(entry.pos) ? entry.pos : Number.MAX_SAFE_INTEGER
            })),
            ...this.docKindAnchors.task
                .filter((entry) => clampNumber(Number(entry.headingLevel || 0), 0, 6) > 0)
                .map((entry) => ({
                    kind: 'heading',
                    kindIndex: Number.isInteger(entry.kindIndex) ? entry.kindIndex : null,
                    level: clampNumber(Number(entry.headingLevel || 0), 1, 6),
                    lineNumber: Number.isInteger(entry.lineNumber) ? entry.lineNumber : 1,
                    text: String(entry.displayText || '').trim(),
                    stableId: String(entry.stableId || '').trim() || null,
                    pos: Number.isInteger(entry.pos) ? entry.pos : Number.MAX_SAFE_INTEGER
                }))
        ]
            .sort((left, right) => (left.pos - right.pos) || (Number(left.kindIndex ?? 0) - Number(right.kindIndex ?? 0)))
            .map(({ pos, ...entry }) => entry);
    }

    getSearchMatches(query, limit = 200) {
        const normalizedQuery = String(query || '').trim().toLowerCase();
        if (!normalizedQuery) {
            return [];
        }

        const matches = [];
        const pushMatches = (entryMatches = []) => {
            for (const match of entryMatches) {
                matches.push(match);
                if (matches.length >= limit) {
                    return false;
                }
            }

            return true;
        };

        let headingIndex = 0;
        let taskIndex = 0;
        let attachmentIndex = 0;
        const seenAttachmentKeys = new Set();

        this.editor.state.doc.descendants((node, pos) => {
            if (matches.length >= limit) {
                return false;
            }

            const type = node.type?.name;

            if (type === 'heading') {
                const nextMatches = buildTextSearchMatchesForNode(
                    node,
                    pos,
                    normalizedQuery,
                    {
                        kind: 'heading',
                        kindIndex: headingIndex,
                        kindLabel: wt('标题'),
                        lineNumber: this.resolveLineFromPos(pos + 1) || 1
                    }
                );
                headingIndex += 1;
                pushMatches(nextMatches);
                return false;
            }

            if (type === 'taskItem') {
                const firstTextblock = findFirstTextblockInNode(node, pos);
                if (firstTextblock) {
                    const taskHeadingLevel = clampNumber(Number(node.attrs?.headingLevel || 0), 0, 6);
                    const nextMatches = buildTextSearchMatchesForNode(
                        firstTextblock.node,
                        firstTextblock.pos,
                        normalizedQuery,
                        {
                            kind: taskHeadingLevel > 0 ? 'heading' : 'task',
                            kindIndex: taskIndex,
                            kindLabel: taskHeadingLevel > 0 ? wt('标题') : wt('待办'),
                            lineNumber: this.resolveLineFromPos(firstTextblock.pos) || 1
                        }
                    );
                    taskIndex += 1;
                    pushMatches(nextMatches);
                    return false;
                }

                taskIndex += 1;
                return false;
            }

            if (node.isTextblock) {
                const nextMatches = buildTextSearchMatchesForNode(
                    node,
                    pos,
                    normalizedQuery,
                    {
                        kind: 'text',
                        kindIndex: null,
                        kindLabel: wt('正文'),
                        lineNumber: this.resolveLineFromPos(pos + 1) || 1
                    }
                );
                return pushMatches(nextMatches);
            }

            if (node.isText && node.marks?.length) {
                for (const mark of node.marks) {
                    const href = String(mark.attrs?.href || '');
                    if (!/attachments\//i.test(href)) continue;

                    const relativePath = normalizeLinkHref(href).replace(/^\.?\//, '');
                    const label = String(node.text || path.basename(relativePath)).trim();
                    const searchableText = `${label} ${relativePath}`.trim();
                    const normalizedText = searchableText.toLowerCase();
                    const matchIndex = normalizedText.indexOf(normalizedQuery);
                    if (matchIndex === -1) continue;

                    const attachmentKey = `${pos}:${relativePath}:${label}`;
                    if (seenAttachmentKeys.has(attachmentKey)) continue;
                    seenAttachmentKeys.add(attachmentKey);

                    matches.push({
                        kind: 'attachment',
                        kindLabel: wt('附件'),
                        kindIndex: attachmentIndex++,
                        lineNumber: this.resolveLineFromPos(pos) || 1,
                        text: label || path.basename(relativePath),
                        meta: relativePath,
                        snippet: buildSearchSnippet(searchableText, matchIndex, matchIndex + normalizedQuery.length),
                        from: pos,
                        to: pos + node.nodeSize,
                        pos
                    });

                    if (matches.length >= limit) {
                        return false;
                    }
                }
            }

            return true;
        });

        return matches;
    }

    getTodoItems() {
        return collectTaskTodoItemsFromEditorState(this.editor, {
            resolveLineFromPos: (pos) => this.resolveLineFromPos(pos)
        });
    }

    setTaskCheckedByKindIndex(kindIndex, checked) {
        const index = Number(kindIndex);
        if (!Number.isInteger(index) || index < 0) {
            return false;
        }

        const found = getTaskItemNodeByKindIndex(this.editor, index);
        if (!found?.node || typeof found.pos !== 'number') {
            return false;
        }

        const nextChecked = Boolean(checked);
        if (Boolean(found.node.attrs?.checked) === nextChecked) {
            return true;
        }

        const didRun = this.editor.chain().focus(undefined, { scrollIntoView: false }).command(({ tr }) => {
            const currentNode = tr.doc.nodeAt(found.pos);
            if (!currentNode) {
                return false;
            }
            tr.setNodeMarkup(found.pos, undefined, {
                ...currentNode.attrs,
                checked: nextChecked,
                completedAt: nextChecked ? new Date().toISOString() : null
            });
            return true;
        }).run();
        if (!didRun) {
            return false;
        }
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.scheduleRefreshLineMap();
        this.scheduleRefreshRangeSelectionHighlights();
        this.emitChange();
        return true;
    }

    setTaskCheckedByStableId(stableId, checked) {
        const found = getTaskItemNodeByStableId(this.editor, stableId);
        if (!found?.node || typeof found.pos !== 'number') {
            return false;
        }

        const nextChecked = Boolean(checked);
        if (Boolean(found.node.attrs?.checked) === nextChecked) {
            return true;
        }

        const didRun = this.editor.chain().focus(undefined, { scrollIntoView: false }).command(({ tr }) => {
            const currentNode = tr.doc.nodeAt(found.pos);
            if (!currentNode) {
                return false;
            }
            tr.setNodeMarkup(found.pos, undefined, {
                ...currentNode.attrs,
                checked: nextChecked,
                completedAt: nextChecked ? new Date().toISOString() : null
            });
            return true;
        }).run();
        if (!didRun) {
            return false;
        }
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.scheduleRefreshLineMap();
        this.scheduleRefreshRangeSelectionHighlights();
        this.emitChange();
        return true;
    }

    deleteTaskByKindIndex(kindIndex) {
        const index = Number(kindIndex);
        if (!Number.isInteger(index) || index < 0) {
            return false;
        }

        const found = getTaskItemNodeByKindIndex(this.editor, index);
        if (!found?.node || typeof found.pos !== 'number' || !found.node.nodeSize) {
            return false;
        }

        const tr = this.editor.state.tr;
        try {
            tr.setSelection(NodeSelection.create(tr.doc, found.pos));
            tr.deleteSelection();
        } catch {
            tr.delete(found.pos, found.pos + found.node.nodeSize);
        }
        this.editor.view.dispatch(tr.scrollIntoView());
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.scheduleRefreshLineMap();
        this.scheduleRefreshRangeSelectionHighlights();
        this.emitChange();
        return true;
    }

    deleteTaskByStableId(stableId) {
        const found = getTaskItemNodeByStableId(this.editor, stableId);
        if (!found?.node || typeof found.pos !== 'number' || !found.node.nodeSize) {
            return false;
        }

        const tr = this.editor.state.tr;
        try {
            tr.setSelection(NodeSelection.create(tr.doc, found.pos));
            tr.deleteSelection();
        } catch {
            tr.delete(found.pos, found.pos + found.node.nodeSize);
        }
        this.editor.view.dispatch(tr.scrollIntoView());
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.scheduleRefreshLineMap();
        this.scheduleRefreshRangeSelectionHighlights();
        this.emitChange();
        return true;
    }

    moveTaskByStableIdRelativeToStableId(sourceStableId, targetStableId, placeAfter = false) {
        const didMove = moveTodoItemWithinEditor(this.editor, sourceStableId, targetStableId, placeAfter);
        if (!didMove) {
            return false;
        }

        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.scheduleRefreshLineMap();
        this.scheduleRefreshRangeSelectionHighlights();
        this.emitChange();
        return true;
    }

    placeCursorAtTaskTextStart(taskItemName = 'taskItem') {
        const taskContext = findTaskItemSelectionContext(this.editor.state, taskItemName);
        if (!taskContext) {
            return false;
        }

        return focusTaskBoundaryFromContext(this.editor, taskContext, false);
    }

    placeCursorAtTaskTextEnd(taskItemName = 'taskItem') {
        const taskContext = findTaskItemSelectionContext(this.editor.state, taskItemName);
        if (!taskContext) {
            return false;
        }

        return focusTaskBoundaryFromContext(this.editor, taskContext, true);
    }

    getAttachmentReferences() {
        this.refreshLineMap(true);
        return this.docKindAnchors.attachment.map((entry) => {
            const relativePath = String(entry.relativePath || '').replace(/^\/+/, '');
            const fullRelativePath = relativePath.startsWith('attachments/')
                ? relativePath
                : path.join('attachments', relativePath);
            const absolutePath = this.bundlePath
                ? path.resolve(this.bundlePath, fullRelativePath)
                : path.resolve(fullRelativePath);

            let stat = null;
            try {
                stat = fs.existsSync(absolutePath) ? fs.statSync(absolutePath) : null;
            } catch {
                stat = null;
            }

            return {
                label: entry.displayText || path.basename(relativePath),
                relativePath: fullRelativePath,
                absolutePath,
                lineNumber: entry.lineNumber || 1,
                exists: Boolean(stat),
                isDirectory: Boolean(stat && stat.isDirectory()),
                kindIndex: entry.kindIndex,
                pos: Number.isInteger(entry.pos) ? entry.pos : null,
                nodeType: entry.nodeType || '',
                stableId: String(entry.stableId || '').trim() || null,
                isLink: Boolean(entry.isLink)
            };
        });
    }

    getSelectedAttachmentInfo() {
        const selectedNodeView = this.selectedAttachmentNodeView
            || this.selectedPdfNodeView
            || this.selectedVideoNodeView;
        if (selectedNodeView?.getInfo) {
            return selectedNodeView.getInfo();
        }

        const selectedLinkInfo = this.selectedLinkInfo;
        const href = String(selectedLinkInfo?.href || '').trim();
        if (!href || !/attachments\//i.test(href)) {
            return null;
        }

        const displayMeta = this.resolveLinkDisplayMeta(href);
        return {
            ...selectedLinkInfo,
            absolutePath: displayMeta?.absolutePath || '',
            displayMeta
        };
    }

    resolveAttachmentReferenceFromInfo(info) {
        if (!info) {
            return null;
        }

        const attachmentRefs = this.getAttachmentReferences();
        if (!attachmentRefs.length) {
            return null;
        }

        const targetPos = Number.isInteger(info.pos) ? info.pos : null;
        const targetStableId = String(info.stableId || info.node?.attrs?.id || '').trim();
        if (targetStableId) {
            const byStableId = attachmentRefs.find((entry) => String(entry.stableId || '').trim() === targetStableId);
            if (byStableId) {
                return byStableId;
            }
        }

        if (targetPos != null) {
            const byPos = attachmentRefs.find((entry) => Number.isInteger(entry.pos) && entry.pos === targetPos);
            if (byPos) {
                return byPos;
            }
        }

        const targetAbsolutePath = String(info.absolutePath || '').trim();
        const targetHref = normalizeLinkHref(String(info.href || '').trim());
        const targetLineNumber = Number.isInteger(info.lineNumber) ? info.lineNumber : null;
        const matches = attachmentRefs.filter((entry) => (
            (targetAbsolutePath && path.resolve(entry.absolutePath || '') === targetAbsolutePath)
            || (targetHref && normalizeLinkHref(entry.relativePath || '') === targetHref)
        ));

        if (!matches.length) {
            return null;
        }

        if (matches.length === 1) {
            return matches[0];
        }

        if (targetLineNumber != null) {
            const byLine = matches.find((entry) => entry.lineNumber === targetLineNumber);
            if (byLine) {
                return byLine;
            }
        }

        return matches[0];
    }

    getSelectedAttachmentSidebarSelectionKey() {
        const selection = this.editor?.state?.selection || null;
        const selectedNodeType = String(selection?.node?.type?.name || '');
        const selectedNodePos = Number.isInteger(selection?.from) ? selection.from : null;

        if (
            selectedNodePos != null
            && (selectedNodeType === 'kangarooAttachment'
                || selectedNodeType === 'kangarooVideo'
                || selectedNodeType === 'kangarooPdf')
        ) {
            const directMatch = this.getAttachmentReferences().find((entry) => Number.isInteger(entry.pos) && entry.pos === selectedNodePos);
            if (Number.isInteger(directMatch?.kindIndex)) {
                return directMatch.stableId
                    ? `attachment:${directMatch.stableId}`
                    : `ref:${directMatch.kindIndex}`;
            }
        }

        const selectedInfo = this.getSelectedAttachmentInfo();
        const matchedReference = this.resolveAttachmentReferenceFromInfo(selectedInfo);
        if (Number.isInteger(matchedReference?.kindIndex)) {
            return matchedReference.stableId
                ? `attachment:${matchedReference.stableId}`
                : `ref:${matchedReference.kindIndex}`;
        }

        return '';
    }

    jumpToSearchResult(result) {
        if (!result) return false;

        const from = typeof result.from === 'number' ? result.from : null;
        const to = typeof result.to === 'number' ? result.to : from;
        const pos = typeof result.pos === 'number' ? result.pos : from;

        if (from == null || to == null || pos == null) {
            if (Number.isInteger(result.lineNumber) && result.lineNumber > 0) {
                return this.jumpToLine(result.lineNumber);
            }
            return false;
        }

        this.editor.chain().focus().setTextSelection({ from, to }).run();
        this.scrollPositionIntoView(pos);
        return true;
    }

    toggleTodoSelection() {
        const taskContext = this.getTaskItemContext();
        if (taskContext?.node) {
            const headingLevel = clampNumber(Number(taskContext.node.attrs?.headingLevel || 0), 0, 6);
            if (headingLevel > 0) {
                return convertTodoHeadingToHeadingSelection(this.editor, taskContext);
            }
            return this.toggleTaskList();
        }

        const headingContext = findHeadingSelectionContext(this.editor.state, 'heading');
        if (headingContext?.node) {
            return convertHeadingSelectionToTodo(this.editor, headingContext);
        }

        return this.toggleTaskList();
    }

    jumpToTaskByStableId(stableId, options = {}) {
        const found = getTaskItemNodeByStableId(this.editor, stableId);
        if (!found?.node || typeof found.pos !== 'number') {
            return false;
        }

        const taskContext = {
            node: found.node,
            pos: found.pos
        };
        if (!focusTaskBodyFromContext(this.editor, taskContext, false)) {
            const bias = Number.isInteger(options.bias) ? options.bias : 1;
            setSelectionNearPosition(this.editor, found.pos, bias);
        }
        this.scrollPositionIntoView(found.pos);
        return true;
    }

    getCurrentDropLocation() {
        return this.getDropLocationFromPos(this.editor.state.selection.from);
    }

    getDropLocation(clientX, clientY) {
        const dropGap = this.findDropGapForClientY(clientY);
        if (dropGap) {
            return this.getDropLocationForGap(dropGap);
        }

        const position = this.editor.view.posAtCoords({ left: clientX, top: clientY });
        if (!position || typeof position.pos !== 'number') {
            return this.getCurrentDropLocation();
        }

        return this.getDropLocationFromPos(position.pos);
    }

    applyDropLocation(location) {
        if (!location || typeof location.pos !== 'number') return;
        this.editor.chain().focus().setTextSelection(location.pos).run();
    }

    findDropGapForClientY(clientY) {
        if (!Number.isFinite(clientY) || !Array.isArray(this.lineBlocks) || !this.lineBlocks.length) {
            return null;
        }

        let blockRects = [];
        for (const block of this.lineBlocks) {
            const position = this.getEditorPositionForBlock(block);
            if (typeof position !== 'number') continue;

            const rect = this.getDropRectForBlock(block, position);
            if (!rect) continue;

            blockRects.push({
                block,
                rect,
                position
            });
        }

        if (!blockRects.length) {
            return null;
        }

        blockRects = this.collapseAttachmentDropBlocks(blockRects);
        if (!blockRects.length) {
            return null;
        }

        blockRects.sort((left, right) => {
            const topDelta = Math.min(left.rect.top, left.rect.bottom) - Math.min(right.rect.top, right.rect.bottom);
            if (topDelta !== 0) return topDelta;
            return Number(left.block.lineNumber || 0) - Number(right.block.lineNumber || 0);
        });

        const first = blockRects[0];
        const last = blockRects[blockRects.length - 1];
        const firstTop = Math.min(first.rect.top, first.rect.bottom);
        const lastBottom = Math.max(last.rect.top, last.rect.bottom);

        if (clientY <= firstTop) {
            return {
                block: first.block,
                rect: first.rect,
                pos: first.block.pos,
                top: firstTop,
                boundaryType: 'before',
                distance: Math.abs(clientY - firstTop)
            };
        }

        if (clientY >= lastBottom) {
            return {
                block: last.block,
                rect: last.rect,
                pos: Math.min(
                    last.block.pos + Math.max(last.block.nodeSize || 1, 1),
                    this.editor.state.doc.content.size
                ),
                top: lastBottom,
                boundaryType: 'after',
                distance: Math.abs(clientY - lastBottom)
            };
        }

        let best = null;

        for (let index = 0; index < blockRects.length - 1; index++) {
            const current = blockRects[index];
            const next = blockRects[index + 1];
            const currentBottom = Math.max(current.rect.top, current.rect.bottom);
            const nextTop = Math.min(next.rect.top, next.rect.bottom);
            const gapTop = Math.min(currentBottom, nextTop);
            const gapBottom = Math.max(currentBottom, nextTop);
            const center = (currentBottom + nextTop) / 2;
            const boundaryPos = Math.min(
                current.block.pos + Math.max(current.block.nodeSize || 1, 1),
                this.editor.state.doc.content.size
            );

            const candidate = {
                block: current.block,
                nextBlock: next.block,
                rect: current.rect,
                pos: boundaryPos,
                top: center,
                boundaryType: 'between',
                gapTop,
                gapBottom
            };

            if (clientY >= gapTop && clientY <= gapBottom) {
                return candidate;
            }

            const distance = Math.abs(clientY - center);
            if (!best || distance < best.distance || (distance === best.distance && candidate.pos < best.pos)) {
                best = {
                    ...candidate,
                    distance
                };
            }
        }

        return best;
    }

    collapseAttachmentDropBlocks(blockRects = []) {
        const sortedRects = [...blockRects].sort((left, right) => {
            const topDelta = Math.min(left.rect.top, left.rect.bottom) - Math.min(right.rect.top, right.rect.bottom);
            if (topDelta !== 0) return topDelta;
            return Number(left.position || 0) - Number(right.position || 0);
        });
        const collapsed = [];

        for (const entry of sortedRects) {
            const overlapIndex = collapsed.findIndex((existing) => (
                (existing.block?.kind === 'attachment' || entry.block?.kind === 'attachment')
                && this.isDropRectVerticallyOverlapping(existing.rect, entry.rect)
            ));

            if (overlapIndex === -1) {
                collapsed.push(entry);
                continue;
            }

            collapsed[overlapIndex] = this.chooseDropBlockForOverlap(collapsed[overlapIndex], entry);
        }

        return collapsed;
    }

    chooseDropBlockForOverlap(current, candidate) {
        const currentIsAttachment = current.block?.kind === 'attachment';
        const candidateIsAttachment = candidate.block?.kind === 'attachment';
        if (currentIsAttachment !== candidateIsAttachment) {
            return candidateIsAttachment ? candidate : current;
        }

        const currentIsAtomAttachment = currentIsAttachment && !current.block?.isTextblock;
        const candidateIsAtomAttachment = candidateIsAttachment && !candidate.block?.isTextblock;
        if (currentIsAtomAttachment !== candidateIsAtomAttachment) {
            return candidateIsAtomAttachment ? candidate : current;
        }

        const currentHeight = Math.abs(Number(current.rect?.bottom || 0) - Number(current.rect?.top || 0));
        const candidateHeight = Math.abs(Number(candidate.rect?.bottom || 0) - Number(candidate.rect?.top || 0));
        if (candidateHeight > currentHeight) {
            return candidate;
        }

        return current;
    }

    isDropRectVerticallyOverlapping(firstRect, secondRect) {
        if (!firstRect || !secondRect) {
            return false;
        }

        const firstTop = Math.min(firstRect.top, firstRect.bottom);
        const firstBottom = Math.max(firstRect.top, firstRect.bottom);
        const secondTop = Math.min(secondRect.top, secondRect.bottom);
        const secondBottom = Math.max(secondRect.top, secondRect.bottom);
        const overlap = Math.min(firstBottom, secondBottom) - Math.max(firstTop, secondTop);
        if (overlap <= 0) {
            return false;
        }

        const firstHeight = Math.max(firstBottom - firstTop, 1);
        const secondHeight = Math.max(secondBottom - secondTop, 1);
        return overlap >= Math.min(firstHeight, secondHeight) * 0.35;
    }

    getDropRectForBlock(block, position = null) {
        if (!block) {
            return null;
        }

        const fallbackPosition = Number.isInteger(position)
            ? position
            : this.getEditorPositionForBlock(block);
        const fallbackRect = typeof fallbackPosition === 'number'
            ? this.getCoordsForPosition(fallbackPosition)
            : null;

        if (block.kind !== 'attachment') {
            return fallbackRect;
        }

        const cardElement = this.getAttachmentCardElementForBlock(block, fallbackPosition);
        const cardRect = cardElement?.getBoundingClientRect?.() || null;
        if (cardRect && Number.isFinite(cardRect.top) && Number.isFinite(cardRect.bottom)) {
            return cardRect;
        }

        return fallbackRect;
    }

    getAttachmentCardElementForBlock(block, position = null) {
        if (!this.editor?.view) {
            return null;
        }

        const selector = '[data-kangaroo-attachment], [data-kangaroo-video], [data-kangaroo-pdf]';
        const positions = [
            Number.isInteger(position) ? position : null,
            Number.isInteger(block?.pos) ? block.pos : null,
            Number.isInteger(block?.pos) ? block.pos + 1 : null,
            Number.isInteger(block?.pos) ? block.pos - 1 : null
        ].filter((value, index, array) => Number.isInteger(value) && array.indexOf(value) === index);

        for (const candidatePos of positions) {
            try {
                const nodeDom = this.editor.view.nodeDOM(candidatePos);
                if (nodeDom?.matches?.(selector) && nodeDom.isConnected) {
                    return nodeDom;
                }
                if (nodeDom?.querySelector) {
                    const nestedCard = nodeDom.querySelector(selector);
                    if (nestedCard?.isConnected) {
                        return nestedCard;
                    }
                }

                const domAtPos = this.editor.view.domAtPos(candidatePos);
                const element = domAtPos?.node?.nodeType === Node.ELEMENT_NODE
                    ? domAtPos.node
                    : domAtPos?.node?.parentElement || null;
                const cardElement = element?.closest?.(selector) || null;
                if (cardElement?.isConnected) {
                    return cardElement;
                }
                if (element?.querySelector) {
                    const nestedCard = element.querySelector(selector);
                    if (nestedCard?.isConnected) {
                        return nestedCard;
                    }
                }
            } catch {
                continue;
            }
        }

        return null;
    }

    getDropLocationForGap(dropGap) {
        if (!dropGap) {
            return null;
        }

        const containerRect = this.container.getBoundingClientRect();
        const rootRect = this.root.getBoundingClientRect();
        const top = Math.max(Math.round(dropGap.top - containerRect.top - 1.5), 0);

        return {
            type: 'tiptap',
            pos: Math.max(Number(dropGap.pos) || 0, 0),
            left: Math.max(Math.round(rootRect.left - containerRect.left), 0),
            top,
            height: 3,
            width: Math.max(Math.round(rootRect.width || this.host.clientWidth || 24), 24)
        };
    }

    normalizeTaskHeadingNodesFromText() {
        if (!this.editor || this.isApplyingTaskHeadingNormalization) {
            return false;
        }

        const updates = [];
        const paragraphType = this.editor.state.schema.nodes.paragraph;
        this.editor.state.doc.descendants((node, pos) => {
            if (node?.type?.name !== 'taskItem') {
                return true;
            }

            let firstTextblock = null;
            let firstTextblockPos = null;
            node.forEach((child, offset) => {
                if (firstTextblock || !child?.isTextblock) return;
                firstTextblock = child;
                firstTextblockPos = pos + 1 + offset;
            });

            if (!firstTextblock || typeof firstTextblockPos !== 'number') {
                return true;
            }

            const parsedHeading = firstTextblock.type?.name === 'heading'
                ? {
                    level: clampNumber(Number(firstTextblock.attrs?.level || 0), 1, 6),
                    text: String(firstTextblock.textContent || '').trim()
                }
                : parseTaskHeadingText(firstTextblock.textContent || '');
            const currentHeadingLevel = clampNumber(Number(node.attrs?.headingLevel || 0), 0, 6);
            if (!parsedHeading) {
                return true;
            }

            const currentTextContent = String(firstTextblock.textContent || '');
            const nextText = parsedHeading.text;
            const nextHeadingLevel = clampNumber(Number(parsedHeading.level || 0), 0, 6);
            const needsParagraphConversion = paragraphType
                && firstTextblock.type?.name !== 'paragraph';
            const needsTextUpdate = currentTextContent !== nextText;
            const needsHeadingLevelUpdate = currentHeadingLevel !== nextHeadingLevel;

            if (!needsParagraphConversion && !needsTextUpdate && !needsHeadingLevelUpdate) {
                return true;
            }

            updates.push({
                taskItemPos: pos,
                nextHeadingLevel,
                textblockPos: firstTextblockPos,
                textContentSize: firstTextblock.content.size,
                currentTextContent,
                needsParagraphConversion,
                nextText
            });
            return true;
        });

        if (!updates.length) {
            return false;
        }

        this.isApplyingTaskHeadingNormalization = true;
        try {
            let tr = this.editor.state.tr;
            updates.sort((a, b) => b.textblockPos - a.textblockPos).forEach((entry) => {
                tr = tr.setNodeMarkup(entry.taskItemPos, undefined, {
                    ...tr.doc.nodeAt(entry.taskItemPos)?.attrs,
                    headingLevel: entry.nextHeadingLevel
                });
                if (paragraphType && entry.needsParagraphConversion) {
                    tr = tr.setNodeMarkup(entry.textblockPos, paragraphType, {});
                }
                if (entry.currentTextContent !== entry.nextText) {
                    const textFrom = entry.textblockPos + 1;
                    const textTo = textFrom + entry.textContentSize;
                    tr = tr.insertText(entry.nextText, textFrom, textTo);
                }
            });
            this.editor.view.dispatch(tr);
            return true;
        } finally {
            this.isApplyingTaskHeadingNormalization = false;
        }
    }

    collectTaskHeadingLevels() {
        const headingLevels = [];
        this.editor.state.doc.descendants((node) => {
            if (node?.type?.name !== 'taskItem') {
                return true;
            }
            headingLevels.push(clampNumber(Number(node.attrs?.headingLevel || 0), 0, 6));
            return true;
        });
        return headingLevels;
    }

    syncMarkdown() {
        const normalizedMarkdown = normalizeMarkdown(this.editor.getMarkdown());
        const syncedMarkdown = stripTaskCompletionTimestampsFromMarkdown(applyTaskHeadingLevelsToMarkdown(
            normalizedMarkdown,
            markdownMayContainTaskItems(normalizedMarkdown) ? this.collectTaskHeadingLevels() : []
        ));
        captureEditorDocumentState(this);
        this.markdownDirty = false;
        if (syncedMarkdown !== this.currentMarkdown) {
            this.currentMarkdown = syncedMarkdown;
        }
        return this.currentMarkdown;
    }

    emitChange() {
        for (const listener of this.listeners) {
            listener();
        }
    }

    emitSelectionChange() {
        for (const listener of this.listeners) {
            listener({ selectionOnly: true });
        }
    }

    scheduleRefreshLineMap() {
        if (this.lineMapRefreshTimer) return;
        this.lineMapRefreshTimer = window.setTimeout(() => {
            this.lineMapRefreshTimer = null;
            this.refreshLineMap();
        }, 90);
    }

    scheduleRefreshRangeSelectionHighlights() {
        if (this.rangeSelectionHighlightFrame) return;
        this.rangeSelectionHighlightFrame = window.requestAnimationFrame(() => {
            this.rangeSelectionHighlightFrame = null;
            this.refreshRangeSelectionHighlights();
        });
    }

    scheduleMarkdownLinkConversion() {
        if (this.pendingMarkdownLinkConversion) return;
        this.pendingMarkdownLinkConversion = true;

        window.requestAnimationFrame(() => {
            this.pendingMarkdownLinkConversion = false;
            if (this.isApplyingExternalUpdate) return;
            this.convertMarkdownLinksInCurrentTextblock();
        });
    }

    scheduleMarkdownImageConversion() {
        if (this.pendingMarkdownImageConversion) return;
        this.pendingMarkdownImageConversion = true;

        window.requestAnimationFrame(() => {
            this.pendingMarkdownImageConversion = false;
            if (this.suppressNextMarkdownImageConversion) {
                this.suppressNextMarkdownImageConversion = false;
                return;
            }
            if (this.isApplyingExternalUpdate) return;
            this.convertMarkdownImagesInCurrentTextblock();
        });
    }

    convertMarkdownLinksInCurrentTextblock() {
        const context = this.getCurrentTextblockContext();
        if (!context || context.node?.type?.name === 'codeBlock') {
            return false;
        }

        const textStart = context.from + 1;
        const textEnd = Math.max(textStart, context.to - 1);
        const blockText = this.editor.state.doc.textBetween(textStart, textEnd, '\n', '\0');
        const linkMark = this.editor.state.schema.marks.link;
        if (!linkMark) {
            return false;
        }

        let tr = this.editor.state.tr.setMeta('addToHistory', false);
        let didChange = false;
        const existingRanges = collectLinkMarkRanges(this.editor.state.doc, linkMark)
            .filter((range) => range.from >= textStart && range.to <= textEnd);

        for (const range of existingRanges) {
            const parsed = parseEditableMarkdownLinkSource(range.text);
            if (!parsed) {
                tr = tr.removeMark(range.from, range.to, linkMark);
                didChange = true;
                continue;
            }

            const currentHref = String(range.attrs?.href || '');
            const currentTitle = String(range.attrs?.title || '');
            if (currentHref === parsed.href && currentTitle === String(parsed.title || '')) {
                continue;
            }

            tr = tr.removeMark(range.from, range.to, linkMark);
            tr = tr.addMark(
                range.from,
                range.to,
                linkMark.create({
                    ...range.attrs,
                    href: parsed.href,
                    title: parsed.title || null
                })
            );
            didChange = true;
        }

        const matches = findEditableMarkdownLinksInText(blockText);

        for (const entry of matches) {
            const from = textStart + entry.index;
            const to = from + entry.source.length;
            const exactRange = existingRanges.find((range) => range.from === from && range.to === to);
            if (
                exactRange
                && String(exactRange.attrs?.href || '') === entry.href
                && String(exactRange.attrs?.title || '') === String(entry.title || '')
            ) {
                continue;
            }

            tr = tr.removeMark(from, to, linkMark);
            tr = tr.addMark(
                from,
                to,
                linkMark.create({
                    href: entry.href,
                    title: entry.title || null
                })
            );
            didChange = true;
        }

        if (!didChange) {
            return false;
        }

        this.editor.view.dispatch(tr);
        return true;
    }

    convertMarkdownImagesInCurrentTextblock() {
        const context = this.getCurrentTextblockContext();
        if (!context || context.node?.type?.name === 'codeBlock') {
            return false;
        }

        const text = String(context.text || '').trim();
        if (!text) {
            return false;
        }

        const imageMatch = text.match(/^!\[([^\]]*)\]\(([^)\n]+)\)$/);
        if (!imageMatch) {
            return false;
        }

        const imageNode = this.editor.state.schema.nodes.image;
        if (!imageNode) {
            return false;
        }

        const src = normalizeMarkdownUrlLike(imageMatch[2] || '');
        if (!src) {
            return false;
        }

        const textStart = context.from + 1;
        const textEnd = Math.max(textStart, context.to - 1);

        try {
            const tr = this.editor.state.tr.setMeta('addToHistory', false).replaceRangeWith(
                textStart,
                textEnd,
                imageNode.create({
                    src,
                    alt: imageMatch[1] || 'image',
                    title: null
                })
            );
            this.editor.view.dispatch(tr);
            return true;
        } catch {
            return false;
        }
    }

    normalizeVideoNodes() {
        let tr = this.editor.state.tr.setMeta('addToHistory', false);
        let didChange = false;
        const isSameVideoAttrs = (node, nextAttrs) => (
            String(node?.attrs?.href || '') === String(nextAttrs?.href || '')
            && String(node?.attrs?.label || '') === String(nextAttrs?.label || '')
            && String(node?.attrs?.title || '') === String(nextAttrs?.title || '')
            && String(node?.attrs?.identity || '') === String(nextAttrs?.identity || '')
        );

        const linkMark = this.editor.state.schema.marks.link;
        if (linkMark) {
            const ranges = collectLinkMarkRanges(this.editor.state.doc, linkMark);
            for (let index = ranges.length - 1; index >= 0; index--) {
                const range = ranges[index];
                const href = String(range.attrs?.href || '').trim();
                const normalizedRelativeHref = normalizeLinkHref(href).replace(/^\.?\//, '');
                if (!normalizedRelativeHref.startsWith('attachments/') || !isVideoAttachmentHref(normalizedRelativeHref)) {
                    continue;
                }

                const label = getAttachmentDisplayLabel(normalizedRelativeHref, getEditableLinkRangeLabel(range));
                const identity = parseAttachmentIdentityFromTitle(range.attrs?.title || null);
                const title = stripAttachmentIdentityFromTitle(range.attrs?.title || null);
                const nextAttrs = {
                    href: normalizedRelativeHref,
                    label,
                    title,
                    identity
                };
                tr = tr.replaceRangeWith(range.from, range.to, this.editor.state.schema.nodes.kangarooVideo.create({
                    ...nextAttrs
                }));
                didChange = true;
            }
        }

        const videoAttachmentNodes = [];
        this.editor.state.doc.descendants((node, pos) => {
            if (node?.type?.name !== 'kangarooVideo') {
                return true;
            }

            const href = String(node.attrs?.href || '').trim();
            const normalizedRelativeHref = normalizeLinkHref(href).replace(/^\.?\//, '');
            if (!normalizedRelativeHref.startsWith('attachments/') || !isVideoAttachmentHref(normalizedRelativeHref)) {
                return true;
            }

            const nextAttrs = {
                href: normalizedRelativeHref,
                label: getAttachmentDisplayLabel(normalizedRelativeHref, node.attrs?.label || ''),
                title: node.attrs?.title || null,
                identity: node.attrs?.identity || parseAttachmentIdentityFromTitle(node.attrs?.title || null),
                id: node.attrs?.id || null,
                width: node.attrs?.width ?? 560
            };

            if (isSameVideoAttrs(node, nextAttrs) && Number(node.attrs?.width || 560) === Number(nextAttrs.width || 560)) {
                return true;
            }

            videoAttachmentNodes.push({
                pos,
                node,
                href: normalizedRelativeHref,
                nextAttrs
            });
            return true;
        });

        this.editor.state.doc.descendants((node, pos) => {
            if (node?.type?.name !== 'kangarooAttachment') {
                return true;
            }

            const href = String(node.attrs?.href || '').trim();
            const normalizedRelativeHref = normalizeLinkHref(href).replace(/^\.?\//, '');
            if (!normalizedRelativeHref.startsWith('attachments/') || !isVideoAttachmentHref(normalizedRelativeHref)) {
                return true;
            }

            videoAttachmentNodes.push({
                pos,
                node,
                href: normalizedRelativeHref,
                nextAttrs: {
                    href: normalizedRelativeHref,
                    label: getAttachmentDisplayLabel(normalizedRelativeHref, node.attrs?.label || ''),
                    title: node.attrs?.title || null,
                    identity: node.attrs?.identity || parseAttachmentIdentityFromTitle(node.attrs?.title || null),
                    id: node.attrs?.id || null,
                    width: node.attrs?.width ?? 560
                }
            });
            return true;
        });

        for (let index = videoAttachmentNodes.length - 1; index >= 0; index--) {
            const entry = videoAttachmentNodes[index];
            const nextAttrs = entry.nextAttrs || {
                href: entry.href,
                label: getAttachmentDisplayLabel(entry.href, entry.node.attrs?.label || ''),
                title: entry.node.attrs?.title || null,
                identity: entry.node.attrs?.identity || parseAttachmentIdentityFromTitle(entry.node.attrs?.title || null)
            };

            if (entry.node.type?.name === 'kangarooVideo') {
                tr = tr.setNodeMarkup(entry.pos, undefined, nextAttrs);
            } else {
                tr = tr.replaceRangeWith(
                    entry.pos,
                    entry.pos + entry.node.nodeSize,
                    this.editor.state.schema.nodes.kangarooVideo.create(nextAttrs)
                );
            }
            didChange = true;
        }

        if (!didChange) return false;

        this.editor.view.dispatch(tr);
        return true;
    }

    normalizePdfNodes() {
        let tr = this.editor.state.tr.setMeta('addToHistory', false);
        let didChange = false;
        const pdfWidthEntries = collectPdfWidthMetadata(this.currentMarkdown);
        const resolveStoredPdfWidth = (href, title, identity, fallback = 560) => {
            const parsedWidth = parsePdfWidthFromTitle(title || null, null);
            if (parsedWidth != null) {
                return parsedWidth;
            }

            const normalizedHref = normalizePdfNodeHref(href).replace(/^\.?\//, '');
            const normalizedIdentity = String(identity || '').trim() || null;
            const match = pdfWidthEntries.find((entry) => {
                if (!entry || entry.width == null) return false;
                if (normalizedIdentity && entry.identity && entry.identity === normalizedIdentity) {
                    return true;
                }
                return entry.href === normalizedHref;
            });

            return match?.width != null ? clampPdfPreviewWidth(match.width) : fallback;
        };

        // A PDF is a block node. Splitting the surrounding text block preserves
        // adjacent text and comments instead of inserting a block into a paragraph.
        const replaceInlinePdf = (from, to, pdf) => {
            const $from = tr.doc.resolve(from);
            const $to = tr.doc.resolve(to);
            if (!$from.sameParent($to) || !$from.parent.isTextblock || $from.depth < 1) return false;
            const parent = $from.parent;
            const before = parent.content.cut(0, $from.parentOffset);
            const after = parent.content.cut($to.parentOffset);
            const container = $from.node($from.depth - 1);
            const index = $from.index($from.depth - 1);
            const parts = [];
            if (before.size) parts.push(parent.copy(before));
            else if ((container.type.name === 'listItem' || container.type.name === 'taskItem') && index === 0) {
                parts.push(this.editor.state.schema.nodes.paragraph.create());
            }
            parts.push(pdf);
            if (after.size) {
                const attrs = before.size && Object.prototype.hasOwnProperty.call(parent.attrs, 'id')
                    ? { ...parent.attrs, id: null } : parent.attrs;
                parts.push(parent.type.create(attrs, after, parent.marks));
            }
            const fragment = Fragment.fromArray(parts);
            if (!container.canReplace(index, index + 1, fragment)) return false;
            tr = tr.replaceWith($from.before(), $from.after(), fragment);
            return true;
        };

        const candidates = [];
        const linkMark = this.editor.state.schema.marks.link;
        if (linkMark) {
            const ranges = collectLinkMarkRanges(this.editor.state.doc, linkMark);
            for (const range of ranges) {
                const href = String(range.attrs?.href || '').trim();
                const normalizedHref = normalizeLinkHref(href);
                const pdfAbsolutePath = resolvePdfPreviewAbsolutePath(normalizedHref, this.bundlePath);
                if (!pdfAbsolutePath) continue;
                const label = getAttachmentDisplayLabel(normalizedHref, getEditableLinkRangeLabel(range));
                const identity = parseAttachmentIdentityFromTitle(range.attrs?.title || null);
                const width = resolveStoredPdfWidth(normalizedHref, range.attrs?.title || null, identity, 560);
                const title = stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(range.attrs?.title || null));
                candidates.push({ from: range.from, to: range.to, attrs: { href: normalizePdfNodeHref(normalizedHref), label, title, identity, width } });
            }
        }

        this.editor.state.doc.descendants((node, pos) => {
            if (node?.type?.name !== 'kangarooAttachment') return true;
            const href = String(node.attrs?.href || '').trim();
            const normalizedHref = normalizeLinkHref(href);
            if (!resolvePdfPreviewAbsolutePath(normalizedHref, this.bundlePath)) return true;
            const identity = node.attrs?.identity || parseAttachmentIdentityFromTitle(node.attrs?.title || null);
            candidates.push({
                from: pos, to: pos + node.nodeSize,
                attrs: {
                    href: normalizePdfNodeHref(normalizedHref),
                    label: getAttachmentDisplayLabel(normalizedHref, node.attrs?.label || ''),
                    title: stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(node.attrs?.title || null)),
                    identity,
                    width: resolveStoredPdfWidth(normalizedHref, node.attrs?.title || null, identity, 560)
                }
            });
            return true;
        });

        for (const entry of candidates.sort((a, b) => b.from - a.from)) {
            // Markdown tables support inline links, but cannot round-trip a
            // block PDF preview. Keep its original label and href in the cell.
            const location = tr.doc.resolve(entry.from);
            let insideTable = false;
            for (let level = location.depth; level > 0; level--) {
                if (location.node(level).type.name === 'table') { insideTable = true; break; }
            }
            if (insideTable) continue;
            const pdf = this.editor.state.schema.nodes.kangarooPdf.create(entry.attrs);
            if (tr.doc.nodeAt(entry.from)?.type.name === 'kangarooAttachment') {
                tr = tr.replaceWith(entry.from, entry.to, pdf);
                didChange = true;
            } else if (replaceInlinePdf(entry.from, entry.to, pdf)) {
                didChange = true;
            }
        }

        if (!didChange) return false;

        this.editor.view.dispatch(tr);
        return true;
    }

    normalizeAttachmentNodes() {
        const linkMark = this.editor.state.schema.marks.link;
        if (!linkMark) return false;

        const ranges = collectLinkMarkRanges(this.editor.state.doc, linkMark);
        if (!ranges.length) return false;

        let tr = this.editor.state.tr.setMeta('addToHistory', false);
        let didChange = false;

        for (let index = ranges.length - 1; index >= 0; index--) {
            const range = ranges[index];
            const href = String(range.attrs?.href || '').trim();
            const normalizedRelativeHref = normalizeLinkHref(href).replace(/^\.?\//, '');
            if (!normalizedRelativeHref.startsWith('attachments/') || isPdfAttachmentHref(normalizedRelativeHref)) {
                continue;
            }

            const label = getAttachmentDisplayLabel(normalizedRelativeHref, getEditableLinkRangeLabel(range));
            const nodeType = isVideoAttachmentHref(normalizedRelativeHref)
                ? this.editor.state.schema.nodes.kangarooVideo
                : this.editor.state.schema.nodes.kangarooAttachment;
            // Replace only the link: legacy notes can contain several attachments
            // in one paragraph, with other inline content between them.
            tr = tr.replaceRangeWith(range.from, range.to, nodeType.create({
                href: normalizedRelativeHref,
                label,
                title: stripAttachmentIdentityFromTitle(range.attrs?.title || null),
                identity: parseAttachmentIdentityFromTitle(range.attrs?.title || null)
            }));
            didChange = true;
        }

        if (!didChange) return false;

        this.editor.view.dispatch(tr);
        return true;
    }

    ensureStableNodeIds() {
        if (!this.editor) {
            return false;
        }

        const targetTypes = new Set(['taskItem', 'kangarooAttachment', 'kangarooVideo', 'kangarooPdf', 'image']);
        let tr = this.editor.state.tr.setMeta('addToHistory', false);
        let didChange = false;
        const seenIds = new Set();

        this.editor.state.doc.descendants((node, pos) => {
            const typeName = node.type?.name;
            if (!targetTypes.has(typeName)) {
                return true;
            }

            const currentId = String(node.attrs?.id || '').trim();
            const currentKey = currentId ? `${typeName}:${currentId}` : '';
            if (currentKey && !seenIds.has(currentKey)) {
                seenIds.add(currentKey);
                return true;
            }

            const prefix = typeName === 'taskItem'
                ? 'task'
                : typeName === 'kangarooAttachment'
                    ? 'att'
                    : typeName === 'kangarooVideo'
                        ? 'video'
                        : typeName === 'kangarooPdf'
                            ? 'pdf'
                            : 'img';
            let nextId = generateStableNodeId(prefix);
            let nextKey = `${typeName}:${nextId}`;
            while (seenIds.has(nextKey)) {
                nextId = generateStableNodeId(prefix);
                nextKey = `${typeName}:${nextId}`;
            }
            seenIds.add(nextKey);

            tr = tr.setNodeMarkup(pos, undefined, {
                ...node.attrs,
                id: nextId
            });
            didChange = true;
            return true;
        });

        if (!didChange) {
            return false;
        }

        this.editor.view.dispatch(tr);
        return true;
    }

    findAttachmentRelativePathByIdentity(identity, options = {}) {
        if (!this.bundlePath || !identity) {
            return '';
        }

        const attachmentsDir = path.join(this.bundlePath, 'attachments');
        if (!fs.existsSync(attachmentsDir)) {
            return '';
        }

        const requestedRoots = Array.isArray(options.searchRoots)
            ? options.searchRoots
            : null;
        const isWithinAttachments = (candidatePath) => {
            const relativePath = path.relative(attachmentsDir, candidatePath);
            return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
        };
        const searchRoots = requestedRoots === null
            ? [attachmentsDir]
            : requestedRoots
                .map((rootPath) => {
                    try {
                        return path.resolve(String(rootPath || ''));
                    } catch {
                        return '';
                    }
                })
                .filter((rootPath) => rootPath && isWithinAttachments(rootPath) && fs.existsSync(rootPath));
        const stack = Array.from(new Set(searchRoots));
        let matchedRelativePath = '';
        while (stack.length) {
            const currentDir = stack.pop();
            let entryNames = [];

            try {
                entryNames = fs.readdirSync(currentDir);
            } catch {
                entryNames = [];
            }

            for (const entryName of entryNames) {
                const absolutePath = path.join(currentDir, entryName);
                let stat = null;
                try {
                    stat = fs.statSync(absolutePath);
                } catch {
                    stat = null;
                }

                if (!stat) continue;

                if (getAttachmentIdentityFromPath(absolutePath) === identity) {
                    const relativePath = normalizeLinkHref(path.relative(this.bundlePath, absolutePath));
                    if (matchedRelativePath && matchedRelativePath !== relativePath) {
                        return '';
                    }
                    matchedRelativePath = relativePath;
                }

                if (stat.isDirectory()) {
                    stack.push(absolutePath);
                }
            }
        }

        return matchedRelativePath;
    }

    repairAttachmentReferencesByIdentity(options = {}) {
        let tr = this.editor.state.tr.setMeta('addToHistory', false);
        let didChange = false;

        const buildTitle = (title, identity, width = null) => {
            let nextTitle = mergeAttachmentIdentityIntoTitle(title, identity);
            if (width != null) {
                nextTitle = mergePdfWidthIntoTitle(nextTitle, width);
            }
            return nextTitle;
        };

        const getAttachmentMeta = (href, title, identityAttr = null, width = null) => {
            const normalizedHref = normalizeLinkHref(href).replace(/^\.?\//, '');
            if (!normalizedHref.startsWith('attachments/')) {
                return null;
            }

            const absolutePath = this.resolveAttachmentAbsolutePath(normalizedHref);
            const pathExists = Boolean(absolutePath && fs.existsSync(absolutePath));
            // Identity is only a recovery hint for a missing path. It is not a
            // persistent attachment key and must not be refreshed from the current
            // filesystem identity when the href still resolves.
            const effectiveIdentity = identityAttr || parseAttachmentIdentityFromTitle(title) || null;
            let repairedHref = normalizedHref;

            if (!pathExists) {
                repairedHref = this.findAttachmentRelativePathByIdentity(effectiveIdentity, options).replace(/^\.?\//, '');
                if (!repairedHref) {
                    return null;
                }
            }

            const repairedAbsolutePath = this.resolveAttachmentAbsolutePath(repairedHref);
            const repairedIdentity = effectiveIdentity
                || (!pathExists && repairedAbsolutePath ? getAttachmentIdentityFromPath(repairedAbsolutePath) : null);
            const cleanedTitle = stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(title || null));
            const nextTitle = buildTitle(cleanedTitle, repairedIdentity, width);
            const nextLabel = safeDecodeUri(path.basename(repairedHref)) || decodeLinkLabelFromHref(repairedHref);

            return {
                href: repairedHref,
                label: nextLabel,
                title: nextTitle,
                identity: repairedIdentity,
                width
            };
        };

        const linkMark = this.editor.state.schema.marks.link;
        if (linkMark) {
            const ranges = collectLinkMarkRanges(this.editor.state.doc, linkMark);
            for (let index = ranges.length - 1; index >= 0; index--) {
                const range = ranges[index];
                const meta = getAttachmentMeta(range.attrs?.href || '', range.attrs?.title || null, null, null);
                if (!meta) continue;

                if (meta.href !== String(range.attrs?.href || '').trim() || meta.title !== (range.attrs?.title || null)) {
                    const parsedRange = parseEditableMarkdownLinkSource(range.text);
                    const nextSource = meta.href !== String(range.attrs?.href || '').trim() && parsedRange
                        ? composeEditableMarkdownLinkSource(parsedRange.label, meta.href, parsedRange.title || null)
                        : range.text;
                    if (nextSource !== range.text) {
                        tr = tr.insertText(nextSource, range.from, range.to);
                    }
                    const nextTo = range.from + String(nextSource || '').length;
                    tr = tr.removeMark(range.from, nextTo, linkMark);
                    tr = tr.addMark(
                        range.from,
                        nextTo,
                        linkMark.create({
                            ...range.attrs,
                            href: meta.href,
                            title: meta.title
                        })
                    );
                    didChange = true;
                }
            }
        }

        this.editor.state.doc.descendants((node, pos) => {
            const typeName = node?.type?.name;
            if (!['kangarooAttachment', 'kangarooVideo', 'kangarooPdf'].includes(typeName)) {
                return true;
            }

            const width = typeName === 'kangarooPdf' ? clampPdfPreviewWidth(node.attrs?.width) : null;
            const meta = getAttachmentMeta(node.attrs?.href || '', node.attrs?.title || null, node.attrs?.identity || null, width);
            if (!meta) {
                return true;
            }

            const nextAttrs = {
                ...node.attrs,
                href: meta.href,
                label: meta.label,
                title: meta.title,
                identity: meta.identity
            };

            if (typeName === 'kangarooPdf') {
                nextAttrs.width = width;
            }

            const hasChanged = Object.keys(nextAttrs).some((key) => nextAttrs[key] !== node.attrs?.[key]);
            if (hasChanged) {
                tr = tr.setNodeMarkup(pos, undefined, nextAttrs);
                didChange = true;
            }

            return true;
        });

        if (!didChange) {
            return false;
        }

        this.editor.view.dispatch(tr);
        return true;
    }

    repairRenderedAttachmentNodesByAbsolutePath(oldAbsolutePath, newAbsolutePath) {
        if (!this.root || !this.bundlePath) {
            return false;
        }

        const previousAbsolutePath = path.resolve(String(oldAbsolutePath || ''));
        const nextAbsolutePath = path.resolve(String(newAbsolutePath || ''));
        if (!previousAbsolutePath || !nextAbsolutePath) {
            return false;
        }

        const nextRelativeHref = normalizeLinkHref(path.relative(this.bundlePath, nextAbsolutePath));
        if (!nextRelativeHref) {
            return false;
        }

        const previousIdentity = getAttachmentIdentityFromPath(previousAbsolutePath);
        const nextIdentity = getAttachmentIdentityFromPath(nextAbsolutePath) || previousIdentity;
        const selection = this.editor.state.selection;
        const selectionNodeType = selection?.node?.type?.name || '';
        let tr = this.editor.state.tr.setMeta('addToHistory', false);
        let didChange = false;

        const updateNode = (nodeView, absolutePathHint = '') => {
            const node = nodeView?.getNode?.() || null;
            const pos = typeof nodeView?.getPos === 'function' ? nodeView.getPos() : null;
            if (!node || typeof pos !== 'number') {
                return false;
            }

            const typeName = node.type?.name || '';
            if (!['kangarooAttachment', 'kangarooVideo', 'kangarooPdf'].includes(typeName)) {
                return false;
            }

            const currentHref = normalizeLinkHref(node.attrs?.href || '').replace(/^\.?\//, '');
            const resolvedPath = resolveLocalHref(currentHref, this.bundlePath) || '';
            const currentAbsolutePath = path.resolve(String(absolutePathHint || resolvedPath || ''));
            const currentIdentity = node.attrs?.identity || parseAttachmentIdentityFromTitle(node.attrs?.title || null) || (currentAbsolutePath ? getAttachmentIdentityFromPath(currentAbsolutePath) : null);
            const matchesPath = currentAbsolutePath === previousAbsolutePath;
            const matchesIdentity = Boolean(previousIdentity) && currentIdentity === previousIdentity;

            if (!matchesPath && !matchesIdentity) {
                return false;
            }

            const nextLabel = safeDecodeUri(path.basename(nextRelativeHref)) || decodeLinkLabelFromHref(nextRelativeHref);
            const nextAttrs = {
                ...node.attrs,
                href: nextRelativeHref,
                label: nextLabel,
                identity: nextIdentity
            };

            if (typeName === 'kangarooPdf') {
                nextAttrs.title = mergePdfWidthIntoTitle(
                    mergeAttachmentIdentityIntoTitle(
                        stripAttachmentIdentityFromTitle(stripPdfWidthFromTitle(node.attrs?.title || null)),
                        nextIdentity
                    ),
                    node.attrs?.width
                );
                nextAttrs.width = clampPdfPreviewWidth(node.attrs?.width);
            } else {
                nextAttrs.title = mergeAttachmentIdentityIntoTitle(
                    stripAttachmentIdentityFromTitle(node.attrs?.title || null),
                    nextIdentity
                );
            }

            tr = tr.setNodeMarkup(pos, undefined, nextAttrs);
            didChange = true;
            return true;
        };

        for (const element of Array.from(this.root.querySelectorAll('[data-kangaroo-attachment], [data-kangaroo-video], [data-kangaroo-pdf]'))) {
            const nodeView = element.__kangarooAttachmentNodeView
                || element.__kangarooVideoNodeView
                || element.__kangarooPdfNodeView
                || null;
            if (!nodeView) {
                continue;
            }

            const absolutePathHint = String(
                element.getAttribute('data-kangaroo-path')
                || nodeView.getInfo?.()?.absolutePath
                || ''
            ).trim();
            if (updateNode(nodeView, absolutePathHint)) {
                continue;
            }
        }

        if (!didChange) {
            return false;
        }

        this.editor.view.dispatch(tr);
        this.syncMarkdown();
        this.refreshLineMap();
        this.refreshLinkDomState(true);
        this.refreshAttachmentNodeLabels(true);
        this.refreshRangeSelectionHighlights();
        return true;
    }

    refreshLineMap(force = false) {
        if (!force && this.lastLineMapMarkdown === this.currentMarkdown && this.lineBlocks) {
            return this.lineBlocks;
        }

        const normalizedLines = this.currentMarkdown.split('\n').map(normalizeMarkdownLineForMatch);
        const semanticAnchors = buildMarkdownSemanticAnchors(this.currentMarkdown);
        this.docKindAnchors = buildDocKindAnchors(this.editor, semanticAnchors);
        const nextBlocks = [];
        let cursor = 0;
        const blocks = collectDocumentAnchors(this.editor);
        let headingIndex = 0;
        let taskIndex = 0;
        let attachmentIndex = 0;

        for (const block of blocks) {
            if (block.kind === 'heading') {
                block.kindIndex = headingIndex++;
            } else if (block.kind === 'task') {
                block.kindIndex = taskIndex++;
            } else if (block.kind === 'attachment') {
                block.kindIndex = attachmentIndex++;
            } else {
                block.kindIndex = null;
            }
        }

        let headingCursor = 0;
        let taskCursor = 0;
        let attachmentCursor = 0;

        for (const block of blocks) {
            const blockText = block.normalizedText;
            if (block.kind === 'task') {
                const taskAnchor = semanticAnchors.tasks[taskCursor++];
                if (taskAnchor) {
                    cursor = Math.max(cursor, taskAnchor.lineNumber);
                    nextBlocks.push({
                        lineNumber: taskAnchor.lineNumber,
                        normalizedText: blockText,
                        displayText: block.displayText,
                        pos: block.pos,
                        nodeSize: block.nodeSize,
                        isTextblock: block.isTextblock,
                        kind: block.kind,
                        kindIndex: block.kindIndex
                    });
                    continue;
                }
            }

            if (!blockText && block.isTextblock) {
                let emptyLineIndex = -1;
                for (let lineIndex = cursor; lineIndex < normalizedLines.length; lineIndex++) {
                    if (normalizedLines[lineIndex] === '') {
                        emptyLineIndex = lineIndex;
                        cursor = lineIndex + 1;
                        break;
                    }
                }

                if (emptyLineIndex !== -1) {
                    nextBlocks.push({
                        lineNumber: emptyLineIndex + 1,
                        normalizedText: blockText,
                        displayText: block.displayText,
                        pos: block.pos,
                        nodeSize: block.nodeSize,
                        isTextblock: block.isTextblock,
                        kind: block.kind,
                        level: block.level,
                        kindIndex: block.kindIndex
                    });
                }
                continue;
            }

            if (!blockText) continue;

            if (block.kind === 'heading') {
                const headingMatch = findNextHeadingSemanticAnchor(semanticAnchors.headings, headingCursor, block.level);
                if (headingMatch) {
                    headingCursor = headingMatch.nextIndex;
                    cursor = Math.max(cursor, headingMatch.anchor.lineNumber);
                    nextBlocks.push({
                        lineNumber: headingMatch.anchor.lineNumber,
                        normalizedText: blockText,
                        displayText: block.displayText,
                        pos: block.pos,
                        nodeSize: block.nodeSize,
                        isTextblock: block.isTextblock,
                        kind: block.kind,
                        level: block.level,
                        kindIndex: block.kindIndex
                    });
                    continue;
                }
            }

            if (block.kind === 'attachment') {
                const attachmentAnchor = semanticAnchors.attachments[attachmentCursor++];
                if (attachmentAnchor) {
                    cursor = Math.max(cursor, attachmentAnchor.lineNumber);
                    nextBlocks.push({
                        lineNumber: attachmentAnchor.lineNumber,
                        normalizedText: blockText,
                        displayText: block.displayText,
                        pos: block.pos,
                        nodeSize: block.nodeSize,
                        isTextblock: block.isTextblock,
                        kind: block.kind,
                        kindIndex: block.kindIndex
                    });
                    continue;
                }
            }

            let matchedIndex = -1;
            for (let lineIndex = cursor; lineIndex < normalizedLines.length; lineIndex++) {
                if (!normalizedLines[lineIndex]) continue;

                if (isBlockLineMatch(normalizedLines[lineIndex], blockText)) {
                    matchedIndex = lineIndex;
                    cursor = lineIndex + 1;
                    break;
                }
            }

            if (matchedIndex === -1) continue;

            nextBlocks.push({
                lineNumber: matchedIndex + 1,
                normalizedText: blockText,
                displayText: block.displayText,
                pos: block.pos,
                nodeSize: block.nodeSize,
                isTextblock: block.isTextblock,
                kind: block.kind,
                level: block.level,
                kindIndex: block.kindIndex
            });
        }

        this.lineBlocks = nextBlocks;
        this.kindAnchors = {
            heading: nextBlocks.filter((entry) => entry.kind === 'heading').sort((a, b) => a.kindIndex - b.kindIndex),
            task: nextBlocks.filter((entry) => entry.kind === 'task').sort((a, b) => a.kindIndex - b.kindIndex),
            attachment: nextBlocks.filter((entry) => entry.kind === 'attachment').sort((a, b) => a.kindIndex - b.kindIndex)
        };
        this.lastLineMapMarkdown = this.currentMarkdown;
        return this.lineBlocks;
    }

    resolveDisplaySource(src) {
        if (!src) return src;
        const decodedSrc = normalizeLinkHref(src);

        if (/^(data:|https?:|file:)/i.test(decodedSrc)) {
            return decodedSrc;
        }

        if (path.isAbsolute(decodedSrc)) {
            return decodedSrc;
        }

        if (!this.bundlePath) {
            return decodedSrc;
        }

        return pathToFileURL(path.join(this.bundlePath, decodedSrc)).href;
    }

    resolveLinkDisplayMeta(href) {
        return getLinkDisplayMeta(href, this.bundlePath);
    }

    refreshImages(forceReload = false) {
        if (forceReload && this.root) {
            const scrollHost = this.host || this.editor?.view?.dom?.parentElement || null;
            const previousScrollTop = scrollHost ? scrollHost.scrollTop : 0;
            const previousScrollLeft = scrollHost ? scrollHost.scrollLeft : 0;
            for (const element of Array.from(this.root.querySelectorAll('[data-resize-container][data-node="image"]'))) {
                element.__kangarooImageNodeView?.reloadImageSource?.();
            }
            if (scrollHost) {
                // Reloading image sources can reflow the editor; restore the host
                // scroll position so pasted images do not jump the whole page.
                scrollHost.scrollTop = previousScrollTop;
                scrollHost.scrollLeft = previousScrollLeft;
            }
            return true;
        }
        return false;
    }

    refreshVideos(force = false) {
        this.refreshAttachmentNodeLabels(true);
        if (!force) {
            return false;
        }

        this.editor.view.dispatch(this.editor.state.tr);
        return true;
    }

    refreshPdfs(forceOrOptions = false) {
        if (!this.root) return false;

        const options = typeof forceOrOptions === 'object' && forceOrOptions !== null
            ? forceOrOptions
            : { force: Boolean(forceOrOptions) };
        const force = Boolean(options.force);
        const onlyMissing = Boolean(options.onlyMissing);
        let didRefresh = false;
        for (const element of Array.from(this.root.querySelectorAll('[data-kangaroo-pdf]'))) {
            const nodeView = element.__kangarooPdfNodeView || null;
            if (!nodeView || typeof nodeView.refreshPreview !== 'function') {
                continue;
            }
            const frameElement = typeof nodeView.getFrameElement === 'function' ? nodeView.getFrameElement() : null;
            const hasPreview = Boolean(frameElement?.getAttribute?.('src')) && frameElement.style.display !== 'none';
            const hasFallback = Boolean(element.querySelector?.('[data-kangaroo-pdf-viewer][data-pdf-fallback]'));
            if (onlyMissing && hasPreview && !hasFallback) {
                continue;
            }
            nodeView.refreshPreview(force && !onlyMissing);
            didRefresh = true;
        }
        return didRefresh;
    }

    refreshAttachmentNodeLabels(force = false) {
        if (!this.root) return;
        const attachmentSignature = Array.from(this.root.querySelectorAll('[data-kangaroo-attachment], [data-kangaroo-video], [data-kangaroo-pdf]'))
            .map((element) => [
                element.matches?.('[data-kangaroo-pdf]') ? 'pdf' : element.matches?.('[data-kangaroo-video]') ? 'video' : 'attachment',
                element.getAttribute('data-href') || '',
                element.getAttribute('data-label') || '',
                element.getAttribute('title') || '',
                element.getAttribute('data-kangaroo-id') || '',
                element.getAttribute('data-kangaroo-identity') || '',
                element.getAttribute('data-kangaroo-pdf-width') || ''
            ].join('\u0001'))
            .join('\u0002');
        const renderKey = `${this.bundlePath || ''}::${attachmentSignature}`;
        if (!force && this.lastAttachmentNodeLabelsKey === renderKey) {
            return;
        }

        const setAttributeIfChanged = (element, name, value) => {
            const nextValue = String(value ?? '');
            if (element.getAttribute(name) !== nextValue) {
                element.setAttribute(name, nextValue);
            }
        };
        const setTextIfChanged = (element, value) => {
            const nextValue = String(value ?? '');
            if (element.textContent !== nextValue) {
                element.textContent = nextValue;
            }
        };

        const refreshNode = (selector, labelSelector, options = {}) => {
            const {
                baseClass,
                defaultKind,
                defaultBadge,
                defaultIcon
            } = options;
            const elements = Array.from(this.root.querySelectorAll(selector));
            for (const element of elements) {
                const href = String(element.getAttribute('data-href') || '').trim();
                if (!href) continue;
                const nextLabel = getAttachmentDisplayLabel(href, element.getAttribute('data-label') || '');
                const displayMeta = this.resolveLinkDisplayMeta(href);
                const fallbackAbsolutePath = resolvePreviewLinkTarget(href)?.value || '';
                const selectionClasses = ['ProseMirror-selectednode', 'is-selected'].filter((className) => element.classList.contains(className));
                const isInlineRenaming = element.classList.contains('is-inline-renaming');
                const nextKind = displayMeta.kind || defaultKind;

                const fileCardClass = element.classList.contains('kangaroo-file-card') ? 'kangaroo-file-card' : '';
                const nextClassName = [fileCardClass, baseClass, `${baseClass.replace(/-card$/, '')}-${nextKind}`, ...selectionClasses, isInlineRenaming ? 'is-inline-renaming' : ''].filter(Boolean).join(' ');
                if (element.className !== nextClassName) {
                    element.className = nextClassName;
                }
                setAttributeIfChanged(element, 'data-link-kind', nextKind);
                setAttributeIfChanged(element, 'data-kangaroo-path', displayMeta.absolutePath || fallbackAbsolutePath || '');
                setAttributeIfChanged(element, 'title', displayMeta.title || href || '');
                setAttributeIfChanged(element, 'data-label', nextLabel);
                const labelElement = element.querySelector(labelSelector);
                if (labelElement) {
                    setTextIfChanged(labelElement, nextLabel);
                }
                const iconElement = element.querySelector('.kangaroo-attachment-icon-shell > .kangaroo-attachment-icon, .kangaroo-video-icon, .kangaroo-pdf-icon');
                if (iconElement) {
                    if (baseClass === 'kangaroo-video-card') {
                        const iconName = getVscodeFileIconNameForPath(displayMeta, href);
                        const iconInfo = getAttachmentIconInfo(displayMeta, href, iconName);
                        if (iconElement instanceof HTMLImageElement) {
                            if (iconElement.src !== iconInfo.iconUrl) {
                                iconElement.src = iconInfo.iconUrl;
                            }
                            iconElement.alt = displayMeta.badge || nextLabel || 'video';
                        } else {
                            setTextIfChanged(iconElement, displayMeta.icon || defaultIcon || '');
                        }
                    } else if (baseClass === 'kangaroo-file-card' || defaultKind === 'attachment-file' || defaultKind === 'attachment-folder' || defaultKind === 'attachment-missing') {
                        const iconName = getVscodeFileIconNameForPath(displayMeta, href);
                        const iconInfo = getAttachmentIconInfo(displayMeta, href, iconName);
                        iconElement.classList.toggle('kangaroo-attachment-icon--textual', iconInfo.isTextual);
                        if (iconElement.src !== iconInfo.iconUrl) {
                            iconElement.src = iconInfo.iconUrl;
                        }
                        if (iconElement.alt !== (displayMeta.badge || nextLabel || 'file')) {
                            iconElement.alt = displayMeta.badge || nextLabel || 'file';
                        }
                    } else {
                        setTextIfChanged(iconElement, displayMeta.icon || defaultIcon || '');
                    }
                }
                const badgeElement = element.querySelector('.kangaroo-attachment-badge, .kangaroo-video-badge, .kangaroo-pdf-badge');
                if (badgeElement) {
                    setTextIfChanged(badgeElement, displayMeta.badge || defaultBadge);
                }

                const sizeElement = element.querySelector('.kangaroo-file-card-meta');
                if (sizeElement) {
                    const sizeLabel = getFileCardSizeLabel(displayMeta, href, displayMeta.absolutePath || fallbackAbsolutePath);
                    setTextIfChanged(sizeElement, element.matches('[data-kangaroo-attachment]')
                        ? getAttachmentCardMetaLabel(displayMeta, href, sizeLabel)
                        : sizeLabel || displayMeta.badge || defaultBadge);
                }

                if (baseClass === 'kangaroo-video-card') {
                    let playerShell = element.querySelector('[data-kangaroo-video-player-shell]');
                    if (!playerShell) {
                        playerShell = document.createElement('span');
                        playerShell.className = 'kangaroo-video-player-shell';
                        playerShell.dataset.kangarooVideoPlayerShell = '';
                        playerShell.contentEditable = 'false';
                        element.appendChild(playerShell);
                    }

                    let player = playerShell.querySelector('[data-kangaroo-video-player]');
                    if (!player) {
                        player = document.createElement('video');
                        player.className = 'kangaroo-video-player';
                        player.dataset.kangarooVideoPlayer = '';
                        player.controls = true;
                        player.preload = 'metadata';
                        player.playsInline = true;
                        player.setAttribute('controlslist', 'nodownload noremoteplayback');
                        player.contentEditable = 'false';
                        playerShell.appendChild(player);
                    }

                    let fallback = playerShell.querySelector('.kangaroo-video-player-fallback');
                    if (!fallback) {
                        fallback = document.createElement('span');
                        fallback.className = 'kangaroo-video-player-fallback';
                        fallback.setAttribute('aria-hidden', 'true');
                        fallback.contentEditable = 'false';
                        playerShell.appendChild(fallback);
                    }

                    const nextSource = this.resolveDisplaySource(href);
                    const hasSource = Boolean(nextSource);
                    playerShell.dataset.kangarooVideoAvailable = hasSource ? '1' : '0';
                    playerShell.dataset.kangarooVideoMissing = hasSource ? '0' : '1';
                    fallback.textContent = hasSource ? '' : wt('视频无法预览');
                    player.setAttribute('title', nextLabel || displayMeta.badge || '');
                    if (hasSource) {
                        if (player.getAttribute('src') !== nextSource) {
                            player.setAttribute('src', nextSource);
                        }
                    } else if (player.getAttribute('src')) {
                        player.removeAttribute('src');
                    }
                }

                const mediaElement = element.querySelector('[data-kangaroo-pdf-element]');
                if (mediaElement) {
                    mediaElement.setAttribute('aria-label', nextLabel);
                }

                const pdfElement = element.querySelector('[data-kangaroo-pdf-element]');
                const pdfViewer = element.querySelector('[data-kangaroo-pdf-viewer]');
                if (pdfElement && pdfViewer) {
                    const nextSrc = this.resolveDisplaySource(href);
                    const identity = String(element.getAttribute('data-kangaroo-identity') || '').trim();
                    pdfElement.alt = nextLabel;
                    keepPdfEditorPreviewStable(pdfElement, pdfViewer, nextLabel || defaultBadge, { source: nextSrc, identity });
                }
            }
        };

        refreshNode('[data-kangaroo-attachment]', '.kangaroo-attachment-label', {
            baseClass: 'kangaroo-attachment-card',
            defaultKind: 'attachment-file',
            defaultBadge: wt('文件'),
            defaultIcon: '📄'
        });
        refreshNode('[data-kangaroo-video]', '.kangaroo-video-label', {
            baseClass: 'kangaroo-video-card',
            defaultKind: 'attachment-video',
            defaultBadge: wt('视频'),
            defaultIcon: '🎬'
        });
        refreshNode('[data-kangaroo-pdf]', '.kangaroo-pdf-label', {
            baseClass: 'kangaroo-pdf-card',
            defaultKind: 'attachment-pdf',
            defaultBadge: 'PDF',
            defaultIcon: '📕'
        });
        this.lastAttachmentNodeLabelsKey = renderKey;
    }

    refreshLinkDomState(force = false) {
        if (!this.root) return;
        const renderKey = `${this.bundlePath || ''}::${this.currentMarkdown}`;
        if (!force && this.lastLinkDomStateKey === renderKey) {
            return;
        }

        const apply = () => {
            if (force) {
                for (const button of this.root.querySelectorAll('.inline-task-date')) {
                    button.setAttribute('aria-label', wt('修改待办日期'));
                }
                const openLabel = `${wt('打开')} ↗`;
                for (const button of this.root.querySelectorAll('button.kangaroo-file-card-footer-action')) {
                    if (button.textContent !== openLabel) button.textContent = openLabel;
                }
                for (const fallback of this.root.querySelectorAll('[data-kangaroo-video-player-fallback]')) {
                    if (fallback.textContent && fallback.textContent !== wt('视频无法预览')) fallback.textContent = wt('视频无法预览');
                }
            }
            const links = Array.from(this.root.querySelectorAll('a[href]'));
            for (const link of links) {
                const href = String(link.getAttribute('href') || '');
                const displayMeta = this.resolveLinkDisplayMeta(href);
                link.classList.add('kangaroo-link');
                link.classList.remove(
                    'kangaroo-link-folder',
                    'kangaroo-link-file',
                    'kangaroo-link-link',
                    'kangaroo-link-anchor',
                    'kangaroo-link-missing',
                    'kangaroo-link-attachment-file',
                    'kangaroo-link-attachment-pdf',
                    'kangaroo-link-attachment-folder',
                    'kangaroo-link-attachment-missing'
                );
                if (displayMeta.kind) {
                    link.classList.add(`kangaroo-link-${displayMeta.kind}`);
                }
                link.setAttribute('data-link-kind', displayMeta.kind || 'link');
                link.setAttribute('data-link-icon', displayMeta.icon || '↗');
                link.setAttribute('data-link-badge', displayMeta.badge || wt('链接'));
                link.setAttribute('title', displayMeta.title || href || '');
            }

            this.updateSelectedLinkOverlay();
            this.refreshAttachmentNodeLabels(force);
            this.lastLinkDomStateKey = renderKey;
        };

        window.requestAnimationFrame(apply);
    }

    refreshRangeSelectionHighlights() {
        const rootElement = this.root?.querySelector?.('.ProseMirror') || this.root;
        if (!rootElement) return;

        const { selection } = this.editor.state;
        const selectionNodeType = selection?.node?.type?.name || '';
        if (
            this.lastRangeSelectionMarkdown === this.currentMarkdown
            && this.lastRangeSelectionFrom === selection?.from
            && this.lastRangeSelectionTo === selection?.to
            && this.lastRangeSelectionNodeType === selectionNodeType
        ) {
            return;
        }

        for (const element of Array.from(rootElement.querySelectorAll('.is-range-selected, .is-image-selected'))) {
            element.classList.remove('is-range-selected', 'is-image-selected');
        }

        if (selectionNodeType !== 'image' && this.selectedImageNodeView) {
            this.clearSelectedImageNode();
        }
        if (selectionNodeType !== 'kangarooPdf' && this.selectedPdfNodeView) {
            this.clearSelectedPdfNode();
        }
        if (selectionNodeType !== 'kangarooVideo' && this.selectedVideoNodeView) {
            this.clearSelectedVideoNode();
        }
        if (selectionNodeType !== 'kangarooAttachment' && this.selectedAttachmentNodeView) {
            this.clearSelectedAttachmentNode();
        }

        if (!selection || selection.empty) {
            this.lastRangeSelectionMarkdown = this.currentMarkdown;
            this.lastRangeSelectionFrom = selection?.from ?? null;
            this.lastRangeSelectionTo = selection?.to ?? null;
            this.lastRangeSelectionNodeType = selectionNodeType;
            return;
        }

        if (selection.node?.type?.name === 'image' || selection.node?.type?.name === 'kangarooAttachment' || selection.node?.type?.name === 'kangarooVideo' || selection.node?.type?.name === 'kangarooPdf') {
            this.lastRangeSelectionMarkdown = this.currentMarkdown;
            this.lastRangeSelectionFrom = selection.from;
            this.lastRangeSelectionTo = selection.to;
            this.lastRangeSelectionNodeType = selectionNodeType;
            return;
        }

        const from = Math.min(selection.from, selection.to);
        const to = Math.max(selection.from, selection.to);

        const linkMark = this.editor.state.schema.marks.link;
        if (linkMark) {
            const ranges = collectLinkMarkRanges(this.editor.state.doc, linkMark);
            for (const range of ranges) {
                if (range.to <= from || range.from >= to) continue;
                const anchor = this.findLinkElementAtPosition(range.from);
                if (anchor) {
                    anchor.classList.add('is-range-selected');
                }
            }
        }

        this.editor.state.doc.nodesBetween(from, to, (node, pos) => {
            if (node?.type?.name !== 'kangarooAttachment' && node?.type?.name !== 'kangarooVideo' && node?.type?.name !== 'kangarooPdf') {
                return true;
            }

            const domNode = this.editor.view.nodeDOM(pos);
            if (domNode?.classList) {
                domNode.classList.add('is-range-selected');
            }
            return true;
        });

        const browserSelection = window.getSelection?.();
        const selectionRects = [];
        if (browserSelection && browserSelection.rangeCount > 0) {
            for (let index = 0; index < browserSelection.rangeCount; index++) {
                const range = browserSelection.getRangeAt(index);
                selectionRects.push(...Array.from(range.getClientRects()));
                const bounds = range.getBoundingClientRect();
                if (bounds && bounds.width >= 0 && bounds.height >= 0) {
                    selectionRects.push(bounds);
                }
            }
        }

        for (const container of Array.from(rootElement.querySelectorAll('[data-resize-container][data-node="image"]'))) {
            const imageRect = container.getBoundingClientRect();
            const imageParagraph = container.parentElement?.classList?.contains('ProseMirror')
                ? null
                : container.parentElement;
            const intersectsEditorSelection = intersectsEditorSelectionWithDomNode(this.editor.view, container, from, to, 1)
                || (imageParagraph
                    ? intersectsEditorSelectionWithDomNode(this.editor.view, imageParagraph, from, to, 1)
                    : false);
            const intersectsSelection = selectionRects.some((rect) => rectsOverlapWithTolerance(rect, imageRect, 6));
            const intersectsBrowserRange = browserSelection && browserSelection.rangeCount > 0
                ? Array.from({ length: browserSelection.rangeCount }).some((_, index) => {
                    try {
                        const range = browserSelection.getRangeAt(index);
                        return range.intersectsNode(container)
                            || (imageParagraph ? range.intersectsNode(imageParagraph) : false)
                            || rangeContainsOrTouchesNode(range, container);
                    } catch {
                        return false;
                    }
                })
                : false;
            if (intersectsEditorSelection || intersectsSelection || intersectsBrowserRange) {
                setImageSelectionClasses(container, { rangeSelected: true });
            }
        }

        this.lastRangeSelectionMarkdown = this.currentMarkdown;
        this.lastRangeSelectionFrom = selection.from;
        this.lastRangeSelectionTo = selection.to;
        this.lastRangeSelectionNodeType = selectionNodeType;
    }

    getCurrentTextblockElement() {
        const pos = this.editor?.state?.selection?.from;
        if (typeof pos !== 'number') return null;

        try {
            const domAtPos = this.editor.view.domAtPos(pos);
            let element = domAtPos.node?.nodeType === Node.ELEMENT_NODE
                ? domAtPos.node
                : domAtPos.node?.parentElement;

            while (element && element !== this.root) {
                if (element.parentElement?.classList?.contains('ProseMirror')) {
                    return element;
                }
                element = element.parentElement;
            }
        } catch {
            return null;
        }

        return null;
    }

    getCurrentDomTextblockElement() {
        const browserSelection = window.getSelection?.();
        const anchorNode = browserSelection?.anchorNode;
        if (!anchorNode) return null;

        let element = anchorNode.nodeType === Node.ELEMENT_NODE
            ? anchorNode
            : anchorNode.parentElement;

        while (element && element !== this.root) {
            if (element.parentElement?.classList?.contains('ProseMirror')) {
                return element;
            }
            element = element.parentElement;
        }

        return null;
    }

    getLinkInfoAtPoint(clientX, clientY) {
        const elementAtPoint = typeof document !== 'undefined'
            ? document.elementFromPoint(clientX, clientY)
            : null;
        const anchorElement = elementAtPoint?.closest?.('a.kangaroo-link') || null;
        if (anchorElement) {
            return this.getLinkInfoFromElement(anchorElement);
        }

        const position = this.editor.view.posAtCoords({ left: clientX, top: clientY });
        if (!position || typeof position.pos !== 'number') {
            return null;
        }

        return this.getLinkInfoAtPos(position.pos);
    }

    getAttachmentInfoAtPoint(clientX, clientY) {
        const elementAtPoint = typeof document !== 'undefined'
            ? document.elementFromPoint(clientX, clientY)
            : null;
        const attachmentElement = elementAtPoint?.closest?.('[data-kangaroo-attachment]') || null;
        if (attachmentElement) {
            return this.getAttachmentInfoFromElement(attachmentElement);
        }

        const position = this.editor.view.posAtCoords({ left: clientX, top: clientY });
        if (!position || typeof position.pos !== 'number') {
            return null;
        }

        return this.getAttachmentInfoAtPos(position.pos);
    }

    getAttachmentInfoFromElement(element) {
        const nodeView = element?.__kangarooAttachmentNodeView || null;
        if (nodeView?.getInfo) {
            return {
                ...nodeView.getInfo(),
                element: nodeView.getDom?.() || element
            };
        }

        const href = String(element?.getAttribute?.('data-href') || '').trim();
        if (!href) return null;

        const label = String(element?.getAttribute?.('data-label') || element?.textContent || '').trim();
        const displayMeta = this.resolveLinkDisplayMeta(href);

        return {
            pos: null,
            node: null,
            href,
            stableId: String(element?.getAttribute?.('data-kangaroo-id') || '').trim() || null,
            text: label,
            displayMeta,
            element
        };
    }

    getAttachmentInfoAtPos(pos) {
        if (typeof pos !== 'number') {
            return null;
        }

        const maxPos = Math.max(this.editor.state.doc.content.size, 1);
        const positions = [
            clampNumber(pos, 1, maxPos),
            clampNumber(pos - 1, 1, maxPos),
            clampNumber(pos + 1, 1, maxPos)
        ];

        for (const candidate of positions) {
            const resolvedPos = this.editor.state.doc.resolve(candidate);
            const candidatesToCheck = [
                { node: resolvedPos.nodeAfter, pos: candidate },
                {
                    node: resolvedPos.nodeBefore,
                    pos: resolvedPos.nodeBefore ? candidate - resolvedPos.nodeBefore.nodeSize : null
                }
            ];

            for (const candidateInfo of candidatesToCheck) {
                const node = candidateInfo.node;
                const nodePos = candidateInfo.pos;
                if (!['kangarooAttachment', 'kangarooVideo', 'kangarooPdf'].includes(node?.type?.name)
                    || typeof nodePos !== 'number') {
                    continue;
                }

                const href = String(node.attrs?.href || '').trim();
                return {
                    pos: nodePos,
                    node,
                    href,
                    stableId: String(node.attrs?.id || '').trim() || null,
                    text: String(node.attrs?.label || '').trim() || decodeLinkLabelFromHref(href),
                    displayMeta: this.resolveLinkDisplayMeta(href)
                };
            }
        }

        return null;
    }

    getLinkInfoFromElement(anchorElement) {
        if (!anchorElement) return null;

        const href = String(anchorElement.getAttribute('href') || '').trim();
        if (!href) return null;

        const textNodes = getTextNodesUnder(anchorElement);
        let from = null;
        let to = null;

        if (textNodes.length) {
            try {
                from = this.editor.view.posAtDOM(textNodes[0], 0);
                const lastTextNode = textNodes[textNodes.length - 1];
                to = this.editor.view.posAtDOM(lastTextNode, String(lastTextNode.textContent || '').length);
            } catch {
                from = null;
                to = null;
            }
        }

        if (typeof from !== 'number' || typeof to !== 'number' || to < from) {
            const fallback = this.getLinkInfoAtPos(this.editor.view.posAtCoords({
                left: anchorElement.getBoundingClientRect().left + 4,
                top: anchorElement.getBoundingClientRect().top + anchorElement.getBoundingClientRect().height / 2
            })?.pos || null);
            if (fallback) {
                return fallback;
            }

            return null;
        }

        return {
            from,
            to,
            href,
            text: String(anchorElement.textContent || '').trim(),
            displayMeta: this.resolveLinkDisplayMeta(href)
        };
    }

    getLinkInfoAtPos(pos) {
        const linkMarkType = this.editor.state.schema.marks.link;
        if (!linkMarkType || typeof pos !== 'number') {
            return null;
        }

        const maxPos = Math.max(this.editor.state.doc.content.size, 1);
        const positions = [
            clampNumber(pos, 1, maxPos),
            clampNumber(pos - 1, 1, maxPos),
            clampNumber(pos + 1, 1, maxPos)
        ];

        for (const candidate of positions) {
            const range = getMarkRange(this.editor.state.doc.resolve(candidate), linkMarkType);
            if (!range) continue;

            const href = String(range.mark.attrs?.href || '');
            const displayMeta = this.resolveLinkDisplayMeta(href);
            return {
                from: range.from,
                to: range.to,
                href,
                text: this.editor.state.doc.textBetween(range.from, range.to, ' ').trim(),
                displayMeta
            };
        }

        return null;
    }

    selectLinkAtPoint(clientX, clientY) {
        const info = this.getLinkInfoAtPoint(clientX, clientY);
        if (!info) {
            this.clearSelectedLink();
            return null;
        }

        this.selectLink(info);
        return info;
    }

    selectLink(info, options = {}) {
        if (!info?.href) {
            this.clearSelectedLink();
            return false;
        }

        const { preserveSelection = false } = options;
        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        this.selectedLinkInfo = info;
        if (!preserveSelection) {
            this.editor.chain().focus().setTextSelection({ from: info.from, to: info.to }).run();
        }
        window.requestAnimationFrame(() => {
            this.applySelectedLinkElement();
            this.updateSelectedLinkOverlay();
        });
        return true;
    }

    applySelectedLinkElement() {
        this.clearSelectedLinkElement();
        if (!this.selectedLinkInfo) return;

        const anchor = this.findLinkElementAtPosition(this.selectedLinkInfo.from);
        if (!anchor) return;

        this.selectedLinkElement = anchor;
        anchor.classList.add('is-selected');
    }

    findLinkElementAtPosition(pos) {
        if (typeof pos !== 'number') return null;

        const positions = [pos, pos + 1, Math.max(pos - 1, 1)];
        for (const candidate of positions) {
            try {
                const domAtPos = this.editor.view.domAtPos(candidate);
                const element = domAtPos.node?.nodeType === Node.ELEMENT_NODE
                    ? domAtPos.node
                    : domAtPos.node?.parentElement;
                const anchor = element?.closest?.('a.kangaroo-link');
                if (anchor) {
                    return anchor;
                }
            } catch {
                continue;
            }
        }

        return null;
    }

    clearSelectedLinkElement() {
        if (this.selectedLinkElement?.classList) {
            this.selectedLinkElement.classList.remove('is-selected');
        }
        this.selectedLinkElement = null;
    }

    updateSelectedLinkOverlay() {
        if (!this.selectedLinkOverlay) return;
        const rect = this.getSelectedLinkRect();
        if (!rect) {
            this.selectedLinkOverlay.style.display = 'none';
            return;
        }

        const hostRect = this.host.getBoundingClientRect();
        this.selectedLinkOverlay.style.display = 'block';
        this.selectedLinkOverlay.style.left = `${rect.left - hostRect.left + this.host.scrollLeft - 3}px`;
        this.selectedLinkOverlay.style.top = `${rect.top - hostRect.top + this.host.scrollTop - 3}px`;
        this.selectedLinkOverlay.style.width = `${rect.width + 6}px`;
        this.selectedLinkOverlay.style.height = `${rect.height + 6}px`;
    }

    getSelectedLinkRect() {
        if (!this.selectedLinkInfo) return null;

        try {
            const fromDom = this.editor.view.domAtPos(this.selectedLinkInfo.from);
            const toDom = this.editor.view.domAtPos(this.selectedLinkInfo.to);
            if (!fromDom?.node || !toDom?.node) {
                return null;
            }

            const range = document.createRange();
            range.setStart(fromDom.node, fromDom.offset);
            range.setEnd(toDom.node, toDom.offset);
            const rect = range.getBoundingClientRect();
            if (rect && rect.width > 0 && rect.height > 0) {
                return rect;
            }
        } catch {
            // Fall through to anchor lookup.
        }

        const anchor = this.findLinkElementAtPosition(this.selectedLinkInfo.from);
        return anchor?.getBoundingClientRect?.() || null;
    }

    clearSelectedLink() {
        this.clearSelectedLinkElement();
        this.selectedLinkInfo = null;
        if (this.selectedLinkOverlay) {
            this.selectedLinkOverlay.style.display = 'none';
        }
    }

    syncSelectedLinkWithSelection() {
        if (!this.selectedLinkInfo) return;

        const { from, to } = this.editor.state.selection;
        const selectionInsideLink = from >= this.selectedLinkInfo.from && to <= this.selectedLinkInfo.to;
        if ((from === this.selectedLinkInfo.from && to === this.selectedLinkInfo.to) || selectionInsideLink) {
            this.applySelectedLinkElement();
            this.updateSelectedLinkOverlay();
            return;
        }

        this.clearSelectedLink();
    }

    selectAttachment(info, options = {}) {
        if (!info?.href) {
            return false;
        }

        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();

        const stableId = String(info.stableId || info.node?.attrs?.id || '').trim();
        if (stableId) {
            const didSelectByStableId = this.selectAttachmentByStableId(stableId, options);
            if (didSelectByStableId) {
                return true;
            }
        }

        const attachmentRefs = this.getAttachmentReferences();
        const targetAbsolutePath = String(info.absolutePath || '').trim();
        const targetHref = String(info.href || '').trim();
        const matchedReference = attachmentRefs.find((entry) => (
            (targetAbsolutePath && path.resolve(entry.absolutePath || '') === targetAbsolutePath)
            || (targetHref && normalizeLinkHref(entry.relativePath || '') === normalizeLinkHref(targetHref))
        ));

        if (matchedReference && Number.isInteger(matchedReference.kindIndex)) {
            return this.selectBlockByKindIndex('attachment', matchedReference.kindIndex, {
                preferredText: info.text || '',
                lineNumber: matchedReference.lineNumber || info.lineNumber || 1,
                preserveScroll: Boolean(options.preserveScroll)
            });
        }

        const nodeView = info?.nodeView
            || info?.element?.__kangarooAttachmentNodeView
            || this.getAttachmentInfoAtPoint(
                (info.element?.getBoundingClientRect?.().left || 0) + 4,
                (info.element?.getBoundingClientRect?.().top || 0) + 4
            )?.nodeView;

        if (!nodeView) {
            return false;
        }

        this.selectAttachmentNode(nodeView, options);
        this.editor.commands.focus(undefined, {
            scrollIntoView: false
        });

        return true;
    }

    selectAttachmentByStableId(stableId, options = {}) {
        const targetId = String(stableId || '').trim();
        if (!targetId) {
            return false;
        }

        this.refreshLineMap(true);
        const block = this.docKindAnchors.attachment.find((entry) => String(entry.stableId || '').trim() === targetId);
        if (!block || !Number.isInteger(block.kindIndex)) {
            return false;
        }

        return this.selectBlockByKindIndex('attachment', block.kindIndex, {
            ...options,
            stableId: targetId,
            preferredText: options.preferredText || block.displayText || '',
            lineNumber: options.lineNumber || block.lineNumber || 1
        });
    }

    selectAttachmentNode(nodeView, options = {}) {
        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedLink();

        const pos = typeof nodeView?.getPos === 'function'
            ? nodeView.getPos()
            : null;
        if (typeof pos === 'number') {
            this.editor.chain().setNodeSelection(pos).focus(undefined, {
                scrollIntoView: false
            }).run();
        }

        if (this.selectedAttachmentNodeView?.deselect) {
            this.selectedAttachmentNodeView.deselect();
        }

        this.selectedAttachmentNodeView = nodeView;
        this.selectedAttachmentNodeView?.select?.();

        if (!options.preserveScroll && typeof pos === 'number') {
            this.scrollPositionIntoView(pos);
        }
    }

    clearSelectedAttachmentNode() {
        if (this.selectedAttachmentNodeView?.deselect) {
            this.selectedAttachmentNodeView.deselect();
        }

        this.selectedAttachmentNodeView = null;
    }

    clearRenderedAssetSelectionClasses(exceptElement = null) {
        const rootElement = this.root?.querySelector?.('.ProseMirror') || this.root;
        if (!rootElement?.querySelectorAll) {
            return;
        }

        const selector = [
            '[data-kangaroo-attachment]',
            '[data-kangaroo-video]',
            '[data-kangaroo-pdf]',
            'a.kangaroo-link'
        ].join(', ');
        for (const element of Array.from(rootElement.querySelectorAll(selector))) {
            if (element === exceptElement) {
                continue;
            }
            element.classList.remove(
                'ProseMirror-selectednode',
                'is-selected',
                'is-range-selected'
            );
        }
    }

    clearCustomSelections() {
        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();
    }

    placeCaretFromPoint(clientX, clientY) {
        const location = this.editor.view.posAtCoords({
            left: clientX,
            top: clientY
        });
        if (!location || typeof location.pos !== 'number') {
            return false;
        }

        this.clearCustomSelections();
        this.editor.chain().focus(undefined, {
            scrollIntoView: false
        }).setTextSelection(location.pos).run();
        clearBrowserSelection();
        return true;
    }

    deleteSelectedAttachmentNode() {
        const selected = this.selectedAttachmentNodeView;
        if (!selected) {
            return false;
        }

        const pos = selected.getPos?.();
        const node = selected.getNode?.();
        if (typeof pos !== 'number' || !node?.nodeSize) {
            this.clearSelectedAttachmentNode();
            return false;
        }

        this.deleteInteractionHandlers?.onBeforeDelete?.({
            type: 'attachment',
            info: selected.getInfo?.() || null
        });
        const tr = this.editor.state.tr.delete(pos, pos + node.nodeSize).scrollIntoView();
        this.editor.view.dispatch(tr);
        this.clearSelectedAttachmentNode();
        this.focus();
        this.deleteInteractionHandlers?.onAfterDelete?.({
            type: 'attachment',
            info: selected.getInfo?.() || null
        });
        return true;
    }

    deleteSelectedPdfNode() {
        const selected = this.selectedPdfNodeView;
        if (!selected) {
            return false;
        }

        const pos = selected.getPos?.();
        const node = selected.getNode?.();
        if (typeof pos !== 'number' || !node?.nodeSize) {
            this.clearSelectedPdfNode();
            return false;
        }

        this.deleteInteractionHandlers?.onBeforeDelete?.({
            type: 'pdf',
            info: selected.getInfo?.() || null
        });
        const tr = this.editor.state.tr.delete(pos, pos + node.nodeSize).scrollIntoView();
        this.editor.view.dispatch(tr);
        this.clearSelectedPdfNode();
        this.focus();
        this.deleteInteractionHandlers?.onAfterDelete?.({
            type: 'pdf',
            info: selected.getInfo?.() || null
        });
        return true;
    }

    deleteSelectedVideoNode() {
        const selected = this.selectedVideoNodeView;
        if (!selected) {
            return false;
        }

        const pos = selected.getPos?.();
        const node = selected.getNode?.();
        if (typeof pos !== 'number' || !node?.nodeSize) {
            this.clearSelectedVideoNode();
            return false;
        }

        this.deleteInteractionHandlers?.onBeforeDelete?.({
            type: 'video',
            info: selected.getInfo?.() || null
        });
        const tr = this.editor.state.tr.delete(pos, pos + node.nodeSize).scrollIntoView();
        this.editor.view.dispatch(tr);
        this.clearSelectedVideoNode();
        this.focus();
        this.deleteInteractionHandlers?.onAfterDelete?.({
            type: 'video',
            info: selected.getInfo?.() || null
        });
        return true;
    }

    getSelectedLinkInfo() {
        return this.selectedLinkInfo ? { ...this.selectedLinkInfo } : null;
    }

    deleteSelectedLink() {
        if (this.deleteSelectedAttachmentNode()) {
            return true;
        }

        if (this.deleteSelectedPdfNode()) {
            return true;
        }

        if (this.deleteSelectedVideoNode()) {
            return true;
        }

        const selected = this.selectedLinkInfo;
        if (!selected) return false;

        this.deleteInteractionHandlers?.onBeforeDelete?.({
            type: 'link',
            info: selected
        });
        const tr = this.editor.state.tr.delete(selected.from, selected.to).scrollIntoView();
        this.editor.view.dispatch(tr);
        this.clearSelectedLink();
        this.focus();
        this.deleteInteractionHandlers?.onAfterDelete?.({
            type: 'link',
            info: selected
        });
        return true;
    }

    deleteAttachmentByKindIndex(kindIndex) {
        const index = Number(kindIndex);
        if (!Number.isInteger(index) || index < 0) {
            return false;
        }

        const anchor = this.docKindAnchors?.attachment?.find((entry) => entry.kindIndex === index)
            || this.docKindAnchors?.attachment?.find((entry) => entry.lineNumber === index + 1)
            || null;
        if (!anchor || typeof anchor.pos !== 'number') {
            return false;
        }

        const tr = this.editor.state.tr;
        try {
            if (anchor.nodeSize && anchor.nodeSize > 0) {
                tr.delete(anchor.pos, anchor.pos + anchor.nodeSize);
            } else {
                tr.deleteSelection();
            }
        } catch {
            if (!anchor.nodeSize || anchor.nodeSize <= 0) {
                return false;
            }
            tr.delete(anchor.pos, anchor.pos + anchor.nodeSize);
        }

        this.editor.view.dispatch(tr.scrollIntoView());
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();
        this.focus();
        this.syncMarkdown();
        this.scheduleRefreshLineMap?.();
        this.scheduleRefreshRangeSelectionHighlights?.();
        this.emitChange();
        return true;
    }

    restoreDeletedAssetSnapshot(snapshot) {
        if (!snapshot?.nodeJSON || !this.editor?.state?.doc) {
            return false;
        }

        try {
            const node = this.editor.schema.nodeFromJSON(snapshot.nodeJSON);
            const maxPos = this.editor.state.doc.content.size;
            const insertPos = Math.max(0, Math.min(Number(snapshot.pos) || 0, maxPos));
            const tr = this.editor.state.tr.insert(insertPos, node).scrollIntoView();
            this.editor.view.dispatch(tr);
            this.focus();
            return true;
        } catch {
            return false;
        }
    }

    moveNodeAtPosToPosition(sourcePos, targetPos, options = {}) {
        const fromPos = Number(sourcePos);
        const toPos = Number(targetPos);
        if (!Number.isInteger(fromPos) || !Number.isInteger(toPos) || fromPos < 0 || toPos < 0) {
            return false;
        }

        const sourceNode = this.editor?.state?.doc?.nodeAt(fromPos);
        if (!sourceNode || !['image', 'kangarooAttachment', 'kangarooVideo', 'kangarooPdf'].includes(sourceNode.type?.name)) {
            return false;
        }

        const sourceTo = fromPos + sourceNode.nodeSize;
        if (toPos >= fromPos && toPos <= sourceTo) {
            return false;
        }

        const nodeJSON = options.nodeJSON || (typeof sourceNode.toJSON === 'function' ? sourceNode.toJSON() : null);
        if (!nodeJSON) {
            return false;
        }

        try {
            const node = this.editor.schema.nodeFromJSON(nodeJSON);
            const adjustedTargetPos = toPos > fromPos ? toPos - sourceNode.nodeSize : toPos;
            const insertPos = Math.max(0, Math.min(adjustedTargetPos, this.editor.state.doc.content.size));
            const tr = this.editor.state.tr
                .delete(fromPos, sourceTo)
                .insert(insertPos, node)
                .scrollIntoView();

            this.editor.view.dispatch(tr);
            this.focus();
            return true;
        } catch {
            return false;
        }
    }

    selectImageNode(nodeView, options = {}) {
        if (this.selectedImageNodeView === nodeView) {
            return;
        }

        this.clearSelectedPdfNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        const pos = typeof nodeView?.getPos === 'function'
            ? nodeView.getPos()
            : null;
        if (typeof pos === 'number') {
            this.editor.chain().setNodeSelection(pos).focus(undefined, {
                scrollIntoView: false
            }).run();
        }

        if (this.selectedImageNodeView?.deselect) {
            this.selectedImageNodeView.deselect();
        }

        this.selectedImageNodeView = nodeView;
        this.selectedImageNodeView?.select?.();
    }

    clearSelectedImageNode() {
        if (this.selectedImageNodeView?.deselect) {
            this.selectedImageNodeView.deselect();
        }

        this.selectedImageNodeView = null;
    }

    selectPdfNode(nodeView, options = {}) {
        if (this.selectedPdfNodeView === nodeView) {
            const pos = typeof nodeView?.getPos === 'function'
                ? nodeView.getPos()
                : null;
            if (typeof pos === 'number') {
                this.editor.chain().setNodeSelection(pos).focus(undefined, {
                    scrollIntoView: false
                }).run();
            }
            nodeView?.select?.();
            return;
        }

        this.clearSelectedImageNode();
        this.clearSelectedVideoNode();
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();

        const pos = typeof nodeView?.getPos === 'function'
            ? nodeView.getPos()
            : null;
        if (typeof pos === 'number') {
            this.editor.chain().setNodeSelection(pos).focus(undefined, {
                scrollIntoView: false
            }).run();
        }

        if (this.selectedPdfNodeView?.deselect) {
            this.selectedPdfNodeView.deselect();
        }

        this.selectedPdfNodeView = nodeView;
        this.selectedPdfNodeView?.select?.();
    }

    clearSelectedPdfNode() {
        if (this.selectedPdfNodeView?.deselect) {
            this.selectedPdfNodeView.deselect();
        }

        this.selectedPdfNodeView = null;
    }

    selectVideoNode(nodeView, options = {}) {
        if (this.selectedVideoNodeView === nodeView) {
            return;
        }

        this.clearSelectedImageNode();
        this.clearSelectedPdfNode();
        this.clearSelectedAttachmentNode();
        this.clearSelectedLink();

        const pos = typeof nodeView?.getPos === 'function'
            ? nodeView.getPos()
            : null;
        if (typeof pos === 'number') {
            this.editor.chain().setNodeSelection(pos).focus(undefined, {
                scrollIntoView: false
            }).run();
        }

        if (this.selectedVideoNodeView?.deselect) {
            this.selectedVideoNodeView.deselect();
        }

        this.selectedVideoNodeView = nodeView;
        this.selectedVideoNodeView?.select?.();
    }

    clearSelectedVideoNode() {
        if (this.selectedVideoNodeView?.deselect) {
            this.selectedVideoNodeView.deselect();
        }

        this.selectedVideoNodeView = null;
    }

    deleteSelectedImageNode() {
        const selected = this.selectedImageNodeView;
        const selection = this.editor?.state?.selection || null;
        const selectedNode = selection?.node?.type?.name === 'image' ? selection.node : null;
        const pos = selected
            ? selected.getPos?.()
            : (selectedNode ? selection.from : null);
        const node = selected
            ? selected.getNode?.()
            : selectedNode;
        if (typeof pos !== 'number' || !node?.nodeSize) {
            this.clearSelectedImageNode();
            return false;
        }

        const sourceSrc = selected
            ? String(selected.getSourceSrc?.() || '')
            : String(node.attrs?.src || '');
        const resolvedSrc = selected
            ? String(selected.getResolvedSrc?.() || '')
            : String(this.resolveDisplaySource(sourceSrc) || sourceSrc);
        const imagePath = selected
            ? (this.getImageInfoFromNodeView(selected)?.imagePath || '')
            : (this.resolveImagePath(sourceSrc) || this.resolveImagePath(resolvedSrc) || '');
        const selectedInfo = selected?.getInfo?.() || null;
        // Pass enough path context back to the renderer so deletion can trash the
        // underlying file before the document transaction removes the node.
        const deleteMeta = {
            type: 'image',
            info: selectedInfo ? {
                ...selectedInfo,
                absolutePath: selectedInfo.absolutePath || imagePath,
                imagePath: selectedInfo.imagePath || imagePath,
                sourceSrc: selectedInfo.sourceSrc || sourceSrc,
                resolvedSrc: selectedInfo.resolvedSrc || resolvedSrc
            } : {
                pos,
                node,
                nodeView: null,
                element: null,
                cardKind: 'image',
                absolutePath: imagePath,
                imagePath,
                sourceSrc,
                resolvedSrc,
                href: sourceSrc,
                text: String(node.attrs?.alt || '') || 'image',
                imageElement: null
            }
        };
        const beforeDeleteResult = this.deleteInteractionHandlers?.onBeforeDelete?.(deleteMeta);
        if (beforeDeleteResult === false || deleteMeta?.cancelled) {
            return false;
        }

        const tr = this.editor.state.tr.delete(pos, pos + node.nodeSize).scrollIntoView();
        try {
            this.editor.view.dispatch(tr);
        } catch (error) {
            try {
                deleteMeta?.rollback?.();
            } catch {
                // ignore rollback failures
            }
            return false;
        }
        this.clearSelectedImageNode();
        this.focus();
        this.deleteInteractionHandlers?.onAfterDelete?.(deleteMeta);
        return true;
    }

    insertParagraphAfterSelectedImageNode() {
        const selected = this.selectedImageNodeView;
        const pos = selected?.getPos?.();
        if (typeof pos === 'number') {
            this.editor.chain().setNodeSelection(pos).focus(undefined, {
                scrollIntoView: false
            }).run();
        }

        const didInsert = insertParagraphAfterSelectedNode(this.editor, 'image');
        if (didInsert) {
            this.clearSelectedImageNode();
            this.syncMarkdown();
            this.refreshLineMap();
            this.emitChange();
        }

        return didInsert;
    }

    insertParagraphAfterSelectedVideoNode() {
        const selected = this.selectedVideoNodeView;
        const pos = selected?.getPos?.();
        if (typeof pos === 'number') {
            this.editor.chain().setNodeSelection(pos).focus(undefined, {
                scrollIntoView: false
            }).run();
        }

        const didInsert = insertParagraphAfterSelectedNode(this.editor, 'kangarooVideo');
        if (didInsert) {
            this.clearSelectedVideoNode();
            this.syncMarkdown();
            this.refreshLineMap();
            this.emitChange();
        }

        return didInsert;
    }

    resolveImagePath(src) {
        if (!src) return null;
        const decodedSrc = normalizeLinkHref(src);

        if (/^file:/i.test(decodedSrc)) {
            try {
                return fileURLToPath(decodedSrc);
            } catch {
                return null;
            }
        }

        if (/^(data:|https?:)/i.test(decodedSrc)) {
            return null;
        }

        if (path.isAbsolute(decodedSrc)) {
            return decodedSrc;
        }

        if (!this.bundlePath) {
            return null;
        }

        const normalizedSrc = decodedSrc.replace(/^\.?\//, '');
        const candidates = [path.join(this.bundlePath, normalizedSrc)];
        if (normalizedSrc.startsWith('attachments/images/')) {
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\/images\//, 'images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\/images\//, 'assets/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\/images\//, 'attachments/')));
        } else if (normalizedSrc.startsWith('images/')) {
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^images\//, 'assets/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^images\//, 'attachments/images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^images\//, 'attachments/')));
        } else if (normalizedSrc.startsWith('assets/')) {
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^assets\//, 'images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^assets\//, 'attachments/images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^assets\//, 'attachments/')));
        } else if (normalizedSrc.startsWith('attachments/')) {
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\//, 'attachments/images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\//, 'images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\//, 'assets/')));
        }

        for (const candidate of candidates) {
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }

        return candidates[0];
    }

    resolveAttachmentAbsolutePath(href) {
        if (!href) return null;

        const decodedHref = normalizeLinkHref(href);
        if (!decodedHref || !decodedHref.replace(/^\.?\//, '').startsWith('attachments/')) {
            return null;
        }

        if (!this.bundlePath) {
            return null;
        }

        return path.join(this.bundlePath, decodedHref);
    }

    getVideoInfoFromNodeView(nodeView) {
        if (!nodeView) return null;

        const href = String(nodeView.getHref?.() || '');
        const videoPath = this.resolveAttachmentAbsolutePath(href);

        return {
            nodeView,
            href,
            videoPath,
            node: nodeView.getNode?.() || null,
            pos: typeof nodeView.getPos?.() === 'function' ? nodeView.getPos() : null,
            element: nodeView.getDom?.() || null,
            text: String(nodeView.getLabel?.() || '').trim() || decodeLinkLabelFromHref(href),
            displayMeta: this.resolveLinkDisplayMeta(href)
        };
    }

    getVideoInfoAtPoint(clientX, clientY) {
        if (typeof document === 'undefined') return null;

        const elementAtPoint = document.elementFromPoint(clientX, clientY);
        const container = elementAtPoint?.closest?.('[data-kangaroo-video]') || null;
        const nodeView = container?.__kangarooVideoNodeView || null;
        if (!nodeView) {
            return null;
        }

        return this.getVideoInfoFromNodeView(nodeView);
    }

    getPdfInfoFromNodeView(nodeView) {
        if (!nodeView) return null;

        const href = String(nodeView.getHref?.() || '');
        const pdfPath = this.resolveAttachmentAbsolutePath(href);

        return {
            nodeView,
            href,
            pdfPath,
            node: nodeView.getNode?.() || null,
            pos: typeof nodeView.getPos?.() === 'function' ? nodeView.getPos() : null,
            element: nodeView.getDom?.() || null,
            frameElement: nodeView.getFrameElement?.() || null,
            text: String(nodeView.getLabel?.() || '').trim() || decodeLinkLabelFromHref(href),
            displayMeta: this.resolveLinkDisplayMeta(href)
        };
    }

    getPdfInfoAtPoint(clientX, clientY) {
        if (typeof document === 'undefined') return null;

        const elementAtPoint = document.elementFromPoint(clientX, clientY);
        const container = elementAtPoint?.closest?.('[data-kangaroo-pdf]') || null;
        const nodeView = container?.__kangarooPdfNodeView || null;
        if (!nodeView) {
            return null;
        }

        return this.getPdfInfoFromNodeView(nodeView);
    }

    getImageInfoFromNodeView(nodeView) {
        if (!nodeView) return null;

        const sourceSrc = String(nodeView.getSourceSrc?.() || '');
        const resolvedSrc = String(nodeView.getResolvedSrc?.() || '');
        const imagePath = this.resolveImagePath(sourceSrc) || this.resolveImagePath(resolvedSrc);

        return {
            nodeView,
            sourceSrc,
            resolvedSrc,
            imagePath,
            node: nodeView.getNode?.() || null,
            pos: typeof nodeView.getPos?.() === 'function' ? nodeView.getPos() : null,
            element: nodeView.getDom?.() || null,
            imageElement: nodeView.getImageElement?.() || null
        };
    }

    getImageInfoAtPoint(clientX, clientY) {
        if (typeof document === 'undefined') return null;

        const elementAtPoint = document.elementFromPoint(clientX, clientY);
        const container = elementAtPoint?.closest?.('[data-resize-container][data-node="image"]') || null;
        const nodeView = container?.__kangarooImageNodeView || null;
        if (!nodeView) {
            return null;
        }

        return this.getImageInfoFromNodeView(nodeView);
    }

    selectImage(imageInfo, options = {}) {
        const nodeView = imageInfo?.nodeView || imageInfo;
        if (!nodeView) {
            this.clearSelectedImageNode();
            return false;
        }

        this.clearSelectedLink();
        this.selectImageNode(nodeView, options);
        this.editor.commands.focus(undefined, {
            scrollIntoView: false
        });
        return true;
    }

    resolveLineFromNode(node) {
        if (!node) return null;

        const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        const anchor = this.lineBlocks.find((entry) => {
            const anchorNode = this.getHighlightNodeForPosition(this.getEditorPositionForBlock(entry));
            return anchorNode && (anchorNode === element || anchorNode.contains?.(element));
        });
        return anchor?.lineNumber || null;
    }

    resolveLineFromPos(pos) {
        if (typeof pos !== 'number') return null;

        let best = null;

        for (const entry of this.lineBlocks) {
            const start = typeof entry.pos === 'number' ? entry.pos : null;
            const end = typeof entry.pos === 'number' && typeof entry.nodeSize === 'number'
                ? entry.pos + Math.max(entry.nodeSize, 1)
                : null;

            if (start == null || end == null) continue;

            if (pos >= start && pos <= end) {
                return entry.lineNumber || null;
            }

            if (start <= pos) {
                if (!best || start > best.pos) {
                    best = entry;
                }
            }
        }

        return best?.lineNumber || this.lineBlocks[0]?.lineNumber || null;
    }

    findBlockForLine(lineNumber, options = {}) {
        if (!this.lineBlocks.length) return null;

        if (options.preferredKind) {
            const sameKindBlocks = this.lineBlocks.filter((entry) => entry.kind === options.preferredKind);
            const exactKindMatch = sameKindBlocks.find((entry) => entry.lineNumber === lineNumber);
            if (exactKindMatch) {
                return exactKindMatch;
            }

            const preferredKindMatch = this.findBlockByPreferredText(options.preferredText, lineNumber, sameKindBlocks);
            if (preferredKindMatch) {
                return preferredKindMatch;
            }
        }

        const preferredBlock = this.findBlockByPreferredText(options.preferredText, lineNumber);
        if (preferredBlock) {
            return preferredBlock;
        }

        const targetText = this.getTargetTextForLine(lineNumber, options.preferredText);
        if (targetText) {
            const candidates = this.lineBlocks.filter((entry) => (
                isBlockLineMatch(targetText, entry.normalizedText)
                || isBlockLineMatch(entry.normalizedText, targetText)
            ));

            if (candidates.length) {
                candidates.sort((left, right) => {
                    const leftBefore = left.lineNumber <= lineNumber ? 0 : 1;
                    const rightBefore = right.lineNumber <= lineNumber ? 0 : 1;
                    if (leftBefore !== rightBefore) {
                        return leftBefore - rightBefore;
                    }

                    const distance = Math.abs(left.lineNumber - lineNumber) - Math.abs(right.lineNumber - lineNumber);
                    if (distance !== 0) {
                        return distance;
                    }

                    return left.lineNumber - right.lineNumber;
                });

                return candidates[0];
            }
        }

        const closest = this.lineBlocks.reduce((best, entry) => {
            if (!best) return entry;

            const nextDistance = Math.abs(entry.lineNumber - lineNumber);
            const bestDistance = Math.abs(best.lineNumber - lineNumber);
            if (nextDistance !== bestDistance) {
                return nextDistance < bestDistance ? entry : best;
            }

            return entry.lineNumber < best.lineNumber ? entry : best;
        }, null);

        return closest || this.lineBlocks[0];
    }

    findBlockByPreferredText(preferredText, lineNumber, anchors = this.lineBlocks) {
        const normalized = normalizeComparableText(preferredText);
        if (!normalized) return null;

        const exactMatches = anchors.filter((entry) => entry.normalizedText === normalized);
        if (exactMatches.length) {
            return findClosestAnchorByLine(exactMatches, lineNumber);
        }

        const containingMatches = anchors.filter((entry) => (
            normalized.length >= 4
            && (entry.normalizedText.includes(normalized) || normalized.includes(entry.normalizedText))
        ));
        if (containingMatches.length) {
            return findClosestAnchorByLine(containingMatches, lineNumber);
        }

        return null;
    }

    findBlockByKindIndex(kind, kindIndex, options = {}) {
        const index = Number(kindIndex);
        if (!kind || !Number.isInteger(index)) return null;

        const directKindAnchors = this.docKindAnchors[kind] || [];
        const directMatch = directKindAnchors.find((entry) => entry.kindIndex === index);
        if (directMatch) {
            return directMatch;
        }

        const sameKind = this.kindAnchors[kind] || this.lineBlocks.filter((entry) => entry.kind === kind);
        const byIndex = sameKind.find((entry) => entry.kindIndex === index);
        if (byIndex) {
            return byIndex;
        }

        return this.findBlockByPreferredText(options.preferredText, options.lineNumber || 1, sameKind);
    }

    getEditorPositionForBlock(block) {
        if (!block || typeof block.pos !== 'number') {
            return null;
        }

        if (block.kind === 'task' || block.taskItemPos === block.pos) {
            return block.pos;
        }

        if (block.isTextblock) {
            return Math.min(block.pos + 1, this.editor.state.doc.content.size);
        }

        return block.pos;
    }

    getDropLocationFromPos(pos) {
        const coordinates = this.editor.view.coordsAtPos(pos);
        const containerRect = this.container.getBoundingClientRect();
        const rootRect = this.root.getBoundingClientRect();
        const top = coordinates.top - containerRect.top;

        return {
            type: 'tiptap',
            pos,
            left: Math.max(Math.round(rootRect.left - containerRect.left), 0),
            top: Math.max(top, 0),
            height: 3,
            width: Math.max(Math.round(rootRect.width || this.host.clientWidth || 24), 24)
        };
    }

    getCoordsForPosition(position) {
        if (typeof position !== 'number') return null;

        try {
            return this.editor.view.coordsAtPos(position);
        } catch {
            return null;
        }
    }

    getHighlightNodeForPosition(position) {
        if (typeof position !== 'number') return null;

        try {
            const domAtPos = this.editor.view.domAtPos(position);
            const element = domAtPos.node?.nodeType === Node.ELEMENT_NODE
                ? domAtPos.node
                : domAtPos.node?.parentElement;

            return element?.closest?.(
                'h1, h2, h3, h4, h5, h6, p, pre, blockquote, li, [data-resize-container][data-node="image"]'
            ) || null;
        } catch {
            return null;
        }
    }

    scrollPositionIntoView(position) {
        const applyScroll = () => {
            const coords = this.getCoordsForPosition(position);
            if (!coords) return;

            const hostRect = this.host.getBoundingClientRect();
            const topPadding = Math.min(Math.max(this.host.clientHeight * 0.18, 48), 140);
            const targetScrollTop = Math.max(
                this.host.scrollTop + coords.top - hostRect.top - topPadding,
                0
            );
            this.host.scrollTop = targetScrollTop;
        };

        applyScroll();
        window.requestAnimationFrame(applyScroll);
    }

    getTargetTextForLine(lineNumber, preferredText = '') {
        const preferred = normalizeComparableText(preferredText);
        if (preferred) {
            return preferred;
        }

        const lines = this.currentMarkdown.split('\n');
        const indexes = [];
        const targetIndex = Math.max(Math.min(lineNumber - 1, lines.length - 1), 0);

        indexes.push(targetIndex);

        for (let distance = 1; distance <= 2; distance++) {
            if (targetIndex - distance >= 0) {
                indexes.push(targetIndex - distance);
            }
            if (targetIndex + distance < lines.length) {
                indexes.push(targetIndex + distance);
            }
        }

        for (const index of indexes) {
            const normalized = normalizeMarkdownLineForMatch(lines[index]);
            if (normalized) {
                return normalized;
            }
        }

        return '';
    }
}

class SimpleTiptapKangarooEditor {
    constructor(container, initialMarkdown = '') {
        this.container = container;
        this.listeners = new Set();
        this.currentMarkdown = normalizeMarkdown(initialMarkdown);
        this.markdownDirty = false;
        this.currentDocumentJson = null;
        this.currentDocumentDoc = null;
        this.bundlePath = null;
        this.attachmentInteractionHandlers = { onOpen: null, onPreview: null, onContextMenu: null };
        this.imageInteractionHandlers = { onSelect: null, onOpen: null, onContextMenu: null };
        this.linkInteractionHandlers = { onOpen: null, onContextMenu: null };

        container.innerHTML = '';

        this.host = document.createElement('div');
        this.host.className = 'wysiwyg-editor-host simple-tiptap-editor-host';

        this.root = document.createElement('div');
        this.root.className = 'wysiwyg-editor-root simple-tiptap-editor-root';
        this.host.appendChild(this.root);
        container.appendChild(this.host);

        this.editor = new Editor({
            element: this.root,
            content: prepareMarkdownForEditorParsing(this.currentMarkdown),
            contentType: 'markdown',
            autofocus: false,
            extensions: [
                StarterKit.configure({
                    link: false,
                    dropcursor: {
                        color: 'var(--editor-dropcursor-color)',
                        width: 3
                    }
                }),
                GapCursor,
                Underline,
                KangarooTextColor,
                KangarooTextHighlight,
                KangarooLink.configure({
                    openOnClick: false,
                    autolink: false,
                    linkOnPaste: false,
                    protocols: ['http', 'https', 'file', 'mailto', 'zotero']
                }),
                KangarooInlineMath,
                KangarooBlockMath,
                ...createTableExtensions(),
                KangarooImage.configure({
                    resolveSrc: (src) => this.resolveDisplaySource(src),
                    resize: {
                        enabled: false
                    }
                }),
                TaskList,
                KangarooTaskDateInput,
                KangarooTaskItem.configure({
                    nested: true
                }),
                KangarooMathTypingBehavior,
                KangarooMarkdownImageTypingBehavior,
                KangarooAssetWhitespaceSelectionBehavior,
                KangarooMarkdown.configure({
                    markedOptions: {
                        gfm: true,
                        breaks: true
                    }
                })
            ],
            editorProps: {
                attributes: {
                    class: 'kangaroo-prosemirror simple-tiptap-prosemirror'
                }
                ,
                clipboardTextSerializer: (slice) => serializeClipboardSliceToMarkdown(this, slice, {
                    stripTaskTimestamps: true
                })
            },
            onCreate: () => {
                captureEditorDocumentState(this);
                this.syncMarkdown();
            },
            onSelectionUpdate: () => {
                this.emitSelectionChange();
            },
            onUpdate: () => {
                const nextDocumentDoc = this.editor?.state?.doc || null;
                if (nextDocumentDoc && this.currentDocumentDoc && nextDocumentDoc.eq(this.currentDocumentDoc)) {
                    return;
                }

                this.currentDocumentDoc = nextDocumentDoc;
                this.markdownDirty = true;
                this.emitChange();
            }
        });
    }

    destroy() {
        this.editor.destroy();
    }

    syncMarkdown() {
        captureEditorDocumentState(this);
        this.markdownDirty = false;
        const normalizedMarkdown = normalizeMarkdown(this.editor.getMarkdown());
        const syncedMarkdown = applyTaskHeadingLevelsToMarkdown(
            normalizedMarkdown,
            markdownMayContainTaskItems(normalizedMarkdown) ? this.collectTaskHeadingLevels() : []
        );
        if (syncedMarkdown !== this.currentMarkdown) {
            this.currentMarkdown = syncedMarkdown;
        }
        return this.currentMarkdown;
    }

    emitChange() {
        for (const listener of this.listeners) {
            try {
                listener();
            } catch {
                // no-op
            }
        }
    }

    emitSelectionChange() {
        for (const listener of this.listeners) {
            try {
                listener({ selectionOnly: true });
            } catch {
                // no-op
            }
        }
    }

    getRootElement() {
        return this.host;
    }

    onDidChangeModelContent(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    getValue() {
        const liveDoc = this.editor?.state?.doc || null;
        if (!this.markdownDirty && liveDoc && this.currentDocumentDoc && liveDoc.eq(this.currentDocumentDoc)) {
            return this.currentMarkdown;
        }
        return this.syncMarkdown();
    }

    getDocumentJson() {
        try {
            return cloneSerializableValue(this.editor?.getJSON?.() || this.currentDocumentJson);
        } catch {
            return null;
        }
    }

    getLiveMarkdownSnapshot() {
        try {
            return this.getValue();
        } catch {
            return this.currentMarkdown;
        }
    }

    getSelectionSnapshot() {
        const selection = this.editor?.state?.selection;
        if (!selection) return null;
        return {
            from: selection.from,
            to: selection.to,
            scrollTop: this.host ? this.host.scrollTop : 0,
            scrollLeft: this.host ? this.host.scrollLeft : 0
        };
    }

    restoreSelectionSnapshot(snapshot, options = {}) {
        if (!snapshot || !this.editor?.state?.doc) return false;
        const { scrollIntoView = false, focus = true } = options;
        const maxPos = Math.max(this.editor.state.doc.content.size, 1);
        const from = clampNumber(snapshot.from, 1, maxPos);
        const to = clampNumber(snapshot.to, 1, maxPos);
        const restoreViewport = () => {
            if (!this.host) return;
            if (Number.isFinite(snapshot.scrollTop)) {
                this.host.scrollTop = Math.max(0, snapshot.scrollTop);
            }
            if (Number.isFinite(snapshot.scrollLeft)) {
                this.host.scrollLeft = Math.max(0, snapshot.scrollLeft);
            }
        };

        try {
            const commandChain = this.editor.chain();
            if (focus) {
                commandChain.focus(undefined, { scrollIntoView });
            }
            commandChain.setTextSelection({ from, to }).run();
            restoreViewport();
            window.requestAnimationFrame?.(restoreViewport);
            return true;
        } catch {
            restoreViewport();
            return false;
        }
    }

    setValue(markdown, options = {}) {
        const { preserveSelection = false } = options;
        const nextMarkdown = normalizeMarkdown(markdown);
        const liveMarkdown = normalizeMarkdown(this.editor?.getMarkdown?.() || '');
        const selectionSnapshot = preserveSelection
            ? {
                from: this.editor?.state?.selection?.from ?? 1,
                to: this.editor?.state?.selection?.to ?? 1
            }
            : null;

        if (nextMarkdown === this.currentMarkdown && liveMarkdown === this.currentMarkdown) {
            clearBrowserSelection();
            if (selectionSnapshot) {
                this.restoreSelectionSnapshot(selectionSnapshot, { scrollIntoView: false });
            } else {
                resetEditorSelectionToDocumentStart(this.editor);
            }
            return;
        }

        this.currentMarkdown = nextMarkdown;
        clearBrowserSelection();
        this.editor.commands.setContent(prepareMarkdownForEditorParsing(this.currentMarkdown), {
            contentType: 'markdown',
            emitUpdate: false
        });
        this.normalizeTaskHeadingNodesFromText();
        this.runSafeNodeNormalizers();
        captureEditorDocumentState(this);
        if (selectionSnapshot) {
            this.restoreSelectionSnapshot(selectionSnapshot, { scrollIntoView: false });
        } else {
            resetEditorSelectionToDocumentStart(this.editor);
        }
        this.syncMarkdown();
        if (options.emitChange) {
            this.emitChange();
        }
    }

    setDocumentJson(documentJson, options = {}) {
        const { emitChange = false, preserveSelection = false } = options;
        const nextDocumentJson = cloneSerializableValue(documentJson);
        if (!nextDocumentJson) {
            return false;
        }
        const migratedDocumentJson = migrateLegacyLinkMarksToEditableMarkdownJson(
            migrateInlineMediaNodesToBlockJson(nextDocumentJson)
        );

        const selectionSnapshot = preserveSelection
            ? {
                from: this.editor?.state?.selection?.from ?? 1,
                to: this.editor?.state?.selection?.to ?? 1
            }
            : null;

        if (isLiveEditorDocumentEqualToJson(this.editor, migratedDocumentJson)) {
            clearBrowserSelection();
            if (selectionSnapshot) {
                this.restoreSelectionSnapshot(selectionSnapshot, { scrollIntoView: false });
            } else {
                resetEditorSelectionToDocumentStart(this.editor);
            }
            if (emitChange) {
                this.emitChange();
            }
            return true;
        }

        clearBrowserSelection();
        try {
            this.editor.commands.setContent(migratedDocumentJson, {
                emitUpdate: false
            });
        } catch {
            return false;
        }
        this.normalizeTaskHeadingNodesFromText();
        this.runSafeNodeNormalizers();
        captureEditorDocumentState(this);
        this.isApplyingExternalUpdate = false;
        if (selectionSnapshot) {
            this.restoreSelectionSnapshot(selectionSnapshot, { scrollIntoView: false });
        } else {
            resetEditorSelectionToDocumentStart(this.editor);
        }
        this.syncMarkdown();
        if (options.emitChange) {
            this.emitChange();
        }
        return true;
    }

    refreshDisplayState() {
        const liveMarkdown = normalizeMarkdown(this.editor?.getMarkdown?.() || '');
        if (liveMarkdown === this.currentMarkdown) {
            return false;
        }

        this.setValue(this.currentMarkdown, { emitChange: false });
    }

    refreshImages() {}
    refreshLinkDomState() {}
    refreshRangeSelectionHighlights() {}

    focus() {
        this.editor.commands.focus(undefined, { scrollIntoView: false });
    }

    setEditable(editable) {
        this.editor.setEditable(Boolean(editable));
        this.host.classList.toggle('is-readonly', !editable);
    }

    setBundlePath(bundlePath) {
        const nextBundlePath = bundlePath ? path.resolve(String(bundlePath)) : null;
        if (this.bundlePath === nextBundlePath) {
            return;
        }

        this.bundlePath = nextBundlePath;
    }

    updateOptions(options = {}) {
        if (options.fontFamily) {
            this.host.style.setProperty('--wysiwyg-editor-font-family', options.fontFamily);
        }
        if (options.fontSize) {
            this.host.style.setProperty('--wysiwyg-editor-font-size', `${options.fontSize}px`);
        }
    }

    getModel() {
        return {
            getPositionAt: (offset) => getPositionAtOffset(this.currentMarkdown, offset)
        };
    }

    insertText(text) {
        if (!text) return;
        this.editor.chain().focus(undefined, { scrollIntoView: false }).insertContent(text).run();
    }

    insertPlainText(text) {
        return insertPlainTextIntoEditor(this, text);
    }

    insertMarkdown(markdown) {
        if (!markdown) return;
        return insertMarkdownWithImageFallback(this, markdown, { scrollIntoView: false });
    }

    insertHtml(html) {
        if (!html) return false;
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).insertContent(html).run();
    }

    insertSliceJson(sliceJson) {
        if (!sliceJson) return false;
        try {
            const slice = mediaSliceFromJson(this.editor.state.schema, sliceJson);
            const tr = this.editor.state.tr.replaceSelection(slice);
            this.editor.view.dispatch(tr);
            this.focus();
            return true;
        } catch {
            return false;
        }
    }

    insertImage(src, options = {}) {
        const targetSrc = String(src || '').trim();
        if (!targetSrc) return false;
        const scrollHost = this.host || this.editor?.view?.dom?.parentElement || null;
        const previousScrollTop = scrollHost ? scrollHost.scrollTop : 0;
        const previousScrollLeft = scrollHost ? scrollHost.scrollLeft : 0;
        const { updateSelection = true } = options;
        const chain = this.editor.chain().focus(undefined, { scrollIntoView: false }).insertContent({
            type: 'image',
            attrs: {
                src: targetSrc,
                alt: options.alt || 'image',
                title: options.title || null
            }
        }, {
            updateSelection
        });
        if (options.insertTrailingParagraph) {
            chain.enter();
        }
        const didInsert = chain.run();
        if (didInsert && scrollHost) {
            // Keep the editor viewport stable after inserting images so the
            // surrounding page does not jump to the newly inserted node.
            scrollHost.scrollTop = previousScrollTop;
            scrollHost.scrollLeft = previousScrollLeft;
        }
        return didInsert;
    }

    insertLink(label, href, options = {}) {
        const displayLabel = String(label || '').trim();
        const targetHref = String(href || '').trim();
        if (!displayLabel || !targetHref) {
            return false;
        }

        const markdownSource = composeEditableMarkdownLinkSource(
            displayLabel,
            targetHref,
            options.title || null
        );

        const chain = this.editor.chain().focus(undefined, { scrollIntoView: false }).insertContent({
            type: 'text',
            text: markdownSource,
            marks: [{
                type: 'link',
                attrs: { href: targetHref, title: options.title || null }
            }]
        });

        if (options.insertTrailingParagraph) {
            chain.enter();
        }

        return chain.run();
    }

    insertAttachmentLink(relativePath, options = {}) {
        const normalizedRelativePath = normalizeLinkHref(relativePath);
        if (!normalizedRelativePath) return false;
        const label = String(options.label || '').trim() || decodeLinkLabelFromHref(normalizedRelativePath);
        return this.insertLink(label, normalizedRelativePath, options);
    }

    insertAbsolutePathLink(absolutePath, options = {}) {
        const normalizedPath = String(absolutePath || '').trim();
        if (!normalizedPath) return false;
        return this.insertLink(normalizedPath, pathToFileURL(normalizedPath).href, options);
    }

    toggleHeading(level) {
        if (Number(level) === 0) {
            if (this.getTaskItemContext()?.node) return this.applyTaskItemHeadingLevel(0);
            return this.editor.chain().focus(undefined, { scrollIntoView: false }).setParagraph().run();
        }
        const taskContext = this.getTaskItemContext();
        if (taskContext?.node) {
            const requestedLevel = clampNumber(Number(level || 0), 0, 6);
            const currentHeadingLevel = clampNumber(Number(taskContext.node.attrs?.headingLevel || 0), 0, 6);
            const nextHeadingLevel = currentHeadingLevel === requestedLevel ? 0 : requestedLevel;
            return this.applyTaskItemHeadingLevel(nextHeadingLevel);
        }

        return this.editor.chain().focus(undefined, { scrollIntoView: false }).toggleHeading({ level: clampNumber(Number(level), 1, 6) }).run();
    }

    toggleBulletList() {
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).toggleBulletList().run();
    }

    toggleOrderedList() {
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).toggleOrderedList().run();
    }

    toggleBlockquote() {
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).toggleBlockquote().run();
    }

    toggleInlineMath() {
        return toggleUnifiedInlineMath(this.editor);
    }

    toggleBlockMath() {
        return toggleUnifiedBlockMath(this.editor);
    }

    toggleCodeBlock() {
        return toggleUnifiedCodeBlock(this.editor);
    }

    toggleTaskList() {
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).toggleTaskList().run();
    }

    toggleBold() {
        if (this.editor.state.selection.empty) return false;
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).toggleBold().run();
    }

    setTextColor(color) {
        const normalized = normalizeColor(color);
        const chain = this.editor.chain().focus(undefined, { scrollIntoView: false });
        return normalized ? chain.setMark('textColor', { color: normalized }).run() : chain.unsetMark('textColor').run();
    }

    setTextHighlight(color) {
        const normalized = normalizeColor(color);
        const chain = this.editor.chain().focus(undefined, { scrollIntoView: false });
        return normalized ? chain.setMark('textHighlight', { color: normalized }).run() : chain.unsetMark('textHighlight').run();
    }

    toggleUnderline() {
        if (this.editor.state.selection.empty) return false;
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).toggleUnderline().run();
    }

    toggleStrike() {
        if (this.editor.state.selection.empty) return false;
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).toggleStrike().run();
    }

    canConvertSelectedTextToLink() {
        return Boolean(getPlainTextLinkSelection(this.editor));
    }

    convertSelectedTextToLink() {
        return convertPlainTextSelectionToLink(this.editor);
    }

    undo() {
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).undo().run();
    }

    redo() {
        return this.editor.chain().focus(undefined, { scrollIntoView: false }).redo().run();
    }

    getToolbarState() {
        const selectedMathBlocks = getSelectedMathBlockRange(this.editor.state)?.blocks || [];
        return {
            canUndo: false,
            canRedo: false,
            headingLevel: [1, 2, 3, 4, 5, 6].find((level) => this.editor.isActive('heading', { level })) || 0,
            bulletList: this.editor.isActive('bulletList'),
            orderedList: this.editor.isActive('orderedList'),
            blockquote: this.editor.isActive('blockquote'),
            inlineMath: Boolean(getSelectedInlineMathNode(this.editor.state.selection)),
            blockMath: selectedMathBlocks.length > 0 && selectedMathBlocks.every(({ node }) => node.type.name === 'kangarooBlockMath'),
            canToggleInlineMath: canToggleUnifiedInlineMath(this.editor),
            canToggleBlockMath: canToggleUnifiedBlockMath(this.editor, selectedMathBlocks),
            codeBlock: this.editor.isActive('codeBlock'),
            table: getTableState(this.editor),
            canInsertTable: canInsertTable(this.editor),
            taskList: this.editor.isActive('taskList'),
            bold: this.editor.isActive('bold'),
            underline: this.editor.isActive('underline'),
            strike: this.editor.isActive('strike'),
            canConvertSelectionToLink: this.canConvertSelectedTextToLink()
        };
    }

    toggleTodoSelection() {
        const taskContext = this.getTaskItemContext();
        if (taskContext?.node) {
            const headingLevel = clampNumber(Number(taskContext.node.attrs?.headingLevel || 0), 0, 6);
            if (headingLevel > 0) {
                return convertTodoHeadingToHeadingSelection(this.editor, taskContext);
            }
            return this.toggleTaskList();
        }

        const headingContext = findHeadingSelectionContext(this.editor.state, 'heading');
        if (headingContext?.node) {
            return convertHeadingSelectionToTodo(this.editor, headingContext);
        }

        return this.toggleTaskList();
    }

    getAnchorLineFromCursor() {
        const order = this.getCurrentTextblockOrder();
        return Number.isInteger(order) ? order + 1 : 1;
    }

    getAnchorLineFromViewport() {
        return this.getAnchorLineFromCursor();
    }

    getCurrentTextblockOrder() {
        const currentPos = this.editor.state.selection.from;
        let order = 0;
        let found = null;

        this.editor.state.doc.descendants((node, pos) => {
            if (!node?.isTextblock) {
                return true;
            }

            const from = pos + 1;
            const to = pos + Math.max(node.nodeSize - 1, 1);
            if (currentPos >= from && currentPos <= to) {
                found = order;
                return false;
            }

            order += 1;
            return true;
        });

        return found;
    }

    jumpToTextblockOrder(order) {
        if (!Number.isInteger(order) || order < 0) return false;

        let currentOrder = 0;
        let targetPos = null;
        this.editor.state.doc.descendants((node, pos) => {
            if (!node?.isTextblock) {
                return true;
            }

            if (currentOrder === order) {
                targetPos = pos + 1;
                return false;
            }

            currentOrder += 1;
            return true;
        });

        if (typeof targetPos !== 'number') {
            return false;
        }

        this.editor.chain().focus(undefined, { scrollIntoView: false }).setTextSelection(targetPos).run();
        return true;
    }

    jumpToLine(lineNumber) {
        return this.jumpToTextblockOrder(Math.max(0, Number(lineNumber || 1) - 1));
    }

    focusBlockByKindIndex(kind, kindIndex, options = {}) {
        return this.jumpToLine(Number(options.lineNumber || Number(kindIndex || 0) + 1));
    }

    selectBlockByKindIndex(kind, kindIndex, options = {}) {
        return this.focusBlockByKindIndex(kind, kindIndex, options);
    }

    jumpToAnchor(kind, kindIndex, options = {}) {
        return this.focusBlockByKindIndex(kind, kindIndex, options);
    }

    highlightLine() {}

    getSearchMatches(query, limit = 200) {
        const normalizedQuery = String(query || '').trim().toLowerCase();
        if (!normalizedQuery) return [];

        const lines = this.currentMarkdown.split('\n');
        const matches = [];

        for (let index = 0; index < lines.length; index++) {
            const line = lines[index];
            const normalizedLine = line.toLowerCase();
            const matchIndex = normalizedLine.indexOf(normalizedQuery);
            if (matchIndex === -1) continue;

            let kind = 'text';
            let kindLabel = '正文';
            const parsedHeading = parseAnyHeadingMarkdownLine(line);
            if (parsedHeading) {
                kind = 'heading';
                kindLabel = '标题';
            } else if (/^(?:[-+*]|\d+\.)\s+\[[ xX]\]\s+/.test(line)) {
                kind = 'task';
                kindLabel = '待办';
            } else if (/attachments\//i.test(line)) {
                kind = 'attachment';
                kindLabel = '附件';
            }

            matches.push({
                kind,
                kindLabel,
                kindIndex: null,
                lineNumber: index + 1,
                text: parsedHeading ? parsedHeading.text : line.trim(),
                meta: '',
                snippet: buildSearchSnippet(line, matchIndex, matchIndex + normalizedQuery.length),
                from: null,
                to: null,
                pos: null
            });

            if (matches.length >= limit) break;
        }

        return matches;
    }

    jumpToSearchResult(result) {
        if (!result) return false;
        return this.jumpToLine(result.lineNumber || 1);
    }

    getTodoItems() {
        return collectTaskTodoItemsFromEditorState(this.editor);
    }

    setTaskCheckedByKindIndex(kindIndex, checked) {
        const found = getTaskItemNodeByKindIndex(this.editor, kindIndex);
        if (!found?.node || typeof found.pos !== 'number') {
            return false;
        }

        const nextChecked = Boolean(checked);
        if (Boolean(found.node.attrs?.checked) === nextChecked) {
            return true;
        }

        const didRun = this.editor.chain().focus(undefined, { scrollIntoView: false }).command(({ tr }) => {
            const currentNode = tr.doc.nodeAt(found.pos);
            if (!currentNode) {
                return false;
            }
            tr.setNodeMarkup(found.pos, undefined, {
                ...currentNode.attrs,
                checked: nextChecked,
                completedAt: nextChecked ? new Date().toISOString() : null
            });
            return true;
        }).run();
        if (!didRun) {
            return false;
        }
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.emitChange();
        return true;
    }

    setTaskCheckedByStableId(stableId, checked) {
        const found = getTaskItemNodeByStableId(this.editor, stableId);
        if (!found?.node || typeof found.pos !== 'number') {
            return false;
        }

        const nextChecked = Boolean(checked);
        if (Boolean(found.node.attrs?.checked) === nextChecked) {
            return true;
        }

        const didRun = this.editor.chain().focus(undefined, { scrollIntoView: false }).command(({ tr }) => {
            const currentNode = tr.doc.nodeAt(found.pos);
            if (!currentNode) {
                return false;
            }
            tr.setNodeMarkup(found.pos, undefined, {
                ...currentNode.attrs,
                checked: nextChecked,
                completedAt: nextChecked ? new Date().toISOString() : null
            });
            return true;
        }).run();
        if (!didRun) {
            return false;
        }
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.emitChange();
        return true;
    }

    deleteTaskByKindIndex(kindIndex) {
        const index = Number(kindIndex);
        if (!Number.isInteger(index) || index < 0) {
            return false;
        }

        const found = getTaskItemNodeByKindIndex(this.editor, index);
        if (!found?.node || typeof found.pos !== 'number' || !found.node.nodeSize) {
            return false;
        }

        const tr = this.editor.state.tr;
        try {
            tr.setSelection(NodeSelection.create(tr.doc, found.pos));
            tr.deleteSelection();
        } catch {
            tr.delete(found.pos, found.pos + found.node.nodeSize);
        }
        this.editor.view.dispatch(tr.scrollIntoView());
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.emitChange();
        return true;
    }

    deleteTaskByStableId(stableId) {
        const found = getTaskItemNodeByStableId(this.editor, stableId);
        if (!found?.node || typeof found.pos !== 'number' || !found.node.nodeSize) {
            return false;
        }

        const tr = this.editor.state.tr;
        try {
            tr.setSelection(NodeSelection.create(tr.doc, found.pos));
            tr.deleteSelection();
        } catch {
            tr.delete(found.pos, found.pos + found.node.nodeSize);
        }
        this.editor.view.dispatch(tr.scrollIntoView());
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.emitChange();
        return true;
    }

    deleteAttachmentByKindIndex(kindIndex) {
        const index = Number(kindIndex);
        if (!Number.isInteger(index) || index < 0) {
            return false;
        }

        const block = this.findBlockByKindIndex('attachment', index);
        if (!block || typeof block.pos !== 'number') {
            return false;
        }

        const tr = this.editor.state.tr;
        try {
            tr.setSelection(NodeSelection.create(tr.doc, block.pos));
            tr.deleteSelection();
        } catch {
            const nodeSize = Number.isInteger(block.nodeSize) ? block.nodeSize : null;
            if (!nodeSize) {
                return false;
            }
            tr.delete(block.pos, block.pos + nodeSize);
        }

        this.editor.view.dispatch(tr.scrollIntoView());
        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.scheduleRefreshLineMap();
        this.scheduleRefreshRangeSelectionHighlights();
        this.emitChange();
        return true;
    }

    moveTaskByStableIdRelativeToStableId(sourceStableId, targetStableId, placeAfter = false) {
        const didMove = moveTodoItemWithinEditor(this.editor, sourceStableId, targetStableId, placeAfter);
        if (!didMove) {
            return false;
        }

        captureEditorDocumentState(this);
        this.syncMarkdown();
        this.scheduleRefreshLineMap?.();
        this.scheduleRefreshRangeSelectionHighlights?.();
        this.emitChange();
        return true;
    }

    getAttachmentReferences() {
        const references = [];
        const regex = /\[((?:\\[\s\S]|[^\]\\])*)\]\((?:\.?\/)?attachments\/(<[^>]+>|[^)\s]+)(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))?\)/g;
        let match;
        while ((match = regex.exec(this.currentMarkdown)) !== null) {
            const relativePath = `attachments/${String(match[2] || '').replace(/^<|>$/g, '')}`;
            const absolutePath = this.bundlePath
                ? path.resolve(this.bundlePath, normalizeLinkHref(relativePath))
                : path.resolve(normalizeLinkHref(relativePath));
            let stat = null;
            try {
                stat = fs.existsSync(absolutePath) ? fs.statSync(absolutePath) : null;
            } catch {
                stat = null;
            }

            references.push({
                label: String(unescapeMarkdownLinkLabel(match[1] || '') || path.basename(String(match[2] || '').replace(/^<|>$/g, ''))).trim(),
                relativePath,
                absolutePath,
                lineNumber: getLineNumberAtOffset(this.currentMarkdown, match.index),
                exists: Boolean(stat),
                isDirectory: Boolean(stat && stat.isDirectory()),
                kindIndex: references.length
            });
        }
        return references;
    }

    getOutlineEntries() {
        const entries = [];
        this.editor.state.doc.descendants((node, pos) => {
            const type = node?.type?.name;
            const headingLevel = clampNumber(Number(node.attrs?.headingLevel || 0), 0, 6);
            if (type !== 'heading' && !(type === 'taskItem' && headingLevel > 0)) {
                return true;
            }

            entries.push({
                kind: 'heading',
                kindIndex: entries.length,
                level: type === 'heading'
                    ? clampNumber(Number(node.attrs?.level || 1), 1, 6)
                    : headingLevel,
                lineNumber: this.resolveLineFromPos(pos + 1) || 1,
                text: type === 'heading'
                    ? String(node.textContent || '').trim()
                    : String(getTaskItemPrimaryTextblock(node)?.textContent || node.textContent || '').trim(),
                stableId: String(node.attrs?.id || '').trim() || null
            });
            return true;
        });
        return entries;
    }

    setAttachmentInteractionHandlers(handlers = {}) {
        this.attachmentInteractionHandlers = {
            onOpen: typeof handlers.onOpen === 'function' ? handlers.onOpen : null,
            onPreview: typeof handlers.onPreview === 'function' ? handlers.onPreview : null,
            onContextMenu: typeof handlers.onContextMenu === 'function' ? handlers.onContextMenu : null
        };
    }

    setImageInteractionHandlers(handlers = {}) {
        this.imageInteractionHandlers = handlers;
    }

    setLinkInteractionHandlers(handlers = {}) {
        this.linkInteractionHandlers = handlers;
    }

    beginPointerInteraction() {}
    trackPointerInteraction() {}
    endPointerInteraction() {}
    shouldSuppressClickSelection() { return false; }
    preventImageBackspaceFromTrailingEmptyLine() { return false; }

    resolveLinkDisplayMeta(href) {
        return getLinkDisplayMeta(href, this.bundlePath);
    }

    resolveDisplaySource(src) {
        if (!src) return src;
        const decodedSrc = normalizeLinkHref(src);
        if (/^(data:|https?:|file:)/i.test(decodedSrc)) {
            return decodedSrc;
        }
        if (path.isAbsolute(decodedSrc)) {
            return decodedSrc;
        }
        if (!this.bundlePath) {
            return decodedSrc;
        }
        return pathToFileURL(path.join(this.bundlePath, decodedSrc)).href;
    }

    resolveImagePath(src) {
        if (!src) return null;
        const decodedSrc = normalizeLinkHref(src);
        if (/^file:/i.test(decodedSrc)) {
            try {
                return fileURLToPath(decodedSrc);
            } catch {
                return null;
            }
        }
        if (/^(data:|https?:)/i.test(decodedSrc)) {
            return null;
        }
        if (path.isAbsolute(decodedSrc)) {
            return decodedSrc;
        }
        if (!this.bundlePath) {
            return null;
        }
        const normalizedSrc = decodedSrc.replace(/^\.?\//, '');
        const candidates = [path.join(this.bundlePath, normalizedSrc)];
        if (normalizedSrc.startsWith('attachments/images/')) {
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\/images\//, 'images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\/images\//, 'assets/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\/images\//, 'attachments/')));
        } else if (normalizedSrc.startsWith('images/')) {
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^images\//, 'attachments/images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^images\//, 'assets/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^images\//, 'attachments/')));
        } else if (normalizedSrc.startsWith('assets/')) {
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^assets\//, 'attachments/images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^assets\//, 'images/')));
        } else if (normalizedSrc.startsWith('attachments/')) {
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\//, 'attachments/images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\//, 'images/')));
            candidates.push(path.join(this.bundlePath, normalizedSrc.replace(/^attachments\//, 'assets/')));
        }

        for (const candidate of candidates) {
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }

        return candidates[0];
    }

    resolveAttachmentAbsolutePath(href) {
        if (!href || !this.bundlePath) return null;
        const decodedHref = normalizeLinkHref(href);
        if (!decodedHref.replace(/^\.?\//, '').startsWith('attachments/')) return null;
        return path.join(this.bundlePath, decodedHref);
    }

    getSelectedLinkInfo() {
        return null;
    }

    deleteSelectedLink() {
        const { selection } = this.editor.state;
        if (!selection.empty) {
            const tr = this.editor.state.tr.delete(selection.from, selection.to);
            this.editor.view.dispatch(tr);
            return true;
        }

        const linkMark = this.editor.state.schema.marks.link;
        if (!linkMark) return false;
        const range = getMarkRange(this.editor.state.doc.resolve(selection.from), linkMark);
        if (!range) return false;
        const tr = this.editor.state.tr.delete(range.from, range.to);
        this.editor.view.dispatch(tr);
        return true;
    }

    getDropLocation(clientX, clientY) {
        const pos = this.editor.view.posAtCoords({ left: clientX, top: clientY })?.pos;
        if (typeof pos !== 'number') return null;
        return this.getDropLocationFromPos(pos);
    }

    getCurrentDropLocation() {
        return this.getDropLocationFromPos(this.editor.state.selection.from);
    }

    getDropLocationFromPos(pos) {
        const coordinates = this.editor.view.coordsAtPos(pos);
        const containerRect = this.container.getBoundingClientRect();
        const rootRect = this.root.getBoundingClientRect();
        return {
            type: 'tiptap',
            pos,
            left: Math.max(Math.round(rootRect.left - containerRect.left), 0),
            top: Math.max(coordinates.top - containerRect.top, 0),
            height: 3,
            width: Math.max(Math.round(rootRect.width || this.host.clientWidth || 24), 24)
        };
    }

    applyDropLocation(location) {
        if (!location || typeof location.pos !== 'number') return;
        this.editor.chain().focus(undefined, { scrollIntoView: false }).setTextSelection(location.pos).run();
    }
}

Object.assign(KangarooWysiwygEditor.prototype, tableEditorMethods);
Object.assign(SimpleTiptapKangarooEditor.prototype, tableEditorMethods);

function createWysiwygEditor(container, initialMarkdown, options = {}) {
    try {
        const editor = new KangarooWysiwygEditor(container, initialMarkdown, options);
        if (String(initialMarkdown || '').trim()) {
            try {
                editor.setValue(initialMarkdown, {
                    emitChange: false,
                    preserveSelection: false,
                    preserveViewport: false,
                    forceRebuild: true
                });
            } catch (error) {
                try {
                    console.warn('创建编辑器时回退到空文档:', error);
                } catch {
                    // ignore console failures
                }
                try {
                    editor.setValue('', {
                        emitChange: false,
                        preserveSelection: false,
                        preserveViewport: false,
                        forceRebuild: true
                    });
                } catch {
                    // ignore fallback failure
                }
            }
        }
        return editor;
    } catch (error) {
        try {
            console.warn('创建编辑器失败，尝试使用空文档重建:', error);
        } catch {
            // ignore console failures
        }
        const fallbackEditor = new KangarooWysiwygEditor(container, '', options);
        try {
            fallbackEditor.setValue('', {
                emitChange: false,
                preserveSelection: false,
                preserveViewport: false,
                forceRebuild: true
            });
        } catch {
            // ignore fallback failure
        }
        return fallbackEditor;
    }
}

function stripMarkdownAngleBrackets(value) {
    const normalized = String(value || '').trim();
    if (normalized.startsWith('<') && normalized.endsWith('>')) {
        return normalized.slice(1, -1).trim();
    }
    return normalized;
}

function normalizeMarkdownUrlLike(value) {
    const normalized = stripMarkdownAngleBrackets(String(value || '').trim());
    if (!normalized) return normalized;

    const webUrlMatch = normalized.match(/^(https?:)\/(?!\/)(.*)$/i);
    if (webUrlMatch) {
        return `${webUrlMatch[1]}//${webUrlMatch[2]}`;
    }

    return normalized;
}

function tryResolveMarkdownImageInput(view, from, to, text) {
    const state = view?.state;
    const selection = state?.selection;
    const $from = selection?.$from;
    const $to = selection?.$to;
    if (!state || !$from || !$to || !$from.sameParent($to)) {
        return false;
    }

    const parent = $from.parent;
    if (!parent?.isTextblock || parent.type.spec.code || !!($from.nodeBefore || $from.nodeAfter)?.marks.find((mark) => mark.type.spec.code)) {
        return false;
    }

    const nextText = `${String(parent.textContent || '').slice(0, $from.parentOffset)}${String(text || '')}${String(parent.textContent || '').slice($to.parentOffset)}`.trim();
    const match = nextText.match(/^!\[([^\]]*)\]\(([^)\n]+)\)$/);
    if (!match) {
        return false;
    }

    const imageNode = state.schema.nodes.image;
    if (!imageNode) {
        return false;
    }

    const src = normalizeMarkdownUrlLike(match[2] || '');
    if (!src) {
        return false;
    }

    try {
        const tr = state.tr.setMeta('addToHistory', false).replaceWith(
            $from.before(),
            $from.after(),
            imageNode.create({
                src,
                alt: match[1] || 'image',
                title: null
            })
        );
        view.dispatch(tr);
        return true;
    } catch {
        return false;
    }
}

function setImageSelectionClasses(container, { selected = false, rangeSelected = false } = {}) {
    if (!container?.classList) return;

    container.classList.toggle('ProseMirror-selectednode', selected);
    container.classList.toggle('is-selected', selected);
    container.classList.toggle('is-range-selected', rangeSelected);
    container.classList.toggle('is-image-selected', selected || rangeSelected);
}

function canonicalizeMarkdownDestination(rawDestination) {
    const original = String(rawDestination || '').trim();
    const parsed = parseMarkdownLinkDestination(original);
    if (!parsed?.href) return original;

    const href = normalizeMarkdownUrlLike(parsed.href);
    if (!href) return original;

    const normalizedHref = /\s/.test(href) ? `<${href}>` : href;
    return parsed.title
        ? `${normalizedHref} "${escapeMarkdownTitle(parsed.title)}"`
        : normalizedHref;
}

function canonicalizeMarkdownResourceLinks(markdown) {
    let nextMarkdown = String(markdown || '');
    const markdownImageRegex = /!\[([^\]]*)\]\(((?:<[^>]+>|[^()\s]+)(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))?)\)/g;
    const markdownLinkRegex = /(^|[^!])\[([^\]]*)\]\(((?:<[^>]+>|[^()\s]+)(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))?)\)/g;

    nextMarkdown = nextMarkdown.replace(markdownImageRegex, (match, alt, destination) => {
        return `![${alt}](${canonicalizeMarkdownDestination(destination)})`;
    });

    nextMarkdown = nextMarkdown.replace(markdownLinkRegex, (match, prefix, label, destination) => {
        return `${prefix}[${label}](${canonicalizeMarkdownDestination(destination)})`;
    });

    return nextMarkdown;
}

function normalizeMarkdown(markdown) {
    return canonicalizeMarkdownResourceLinks(
        restoreEditableMarkdownLinkSerialization(String(markdown || ''))
            .replace(/\r\n/g, '\n')
    );
}

function prepareMarkdownForEditorParsing(markdown) {
    const normalized = normalizeMarkdown(markdown);
    const lines = normalized.split('\n');
    const isBlankLine = (line) => !String(line || '').trim();
    const isQuoteLine = (line) => /^\s*>/.test(String(line || ''));
    const isBareQuoteLine = (line) => /^\s*>\s*$/.test(String(line || ''));
    const getQuoteMarkerPrefix = (line) => {
        const text = String(line || '');
        const match = text.match(/^(\s*(?:>\s*)+)/);
        if (match?.[1]) {
            return `${match[1].replace(/\s+$/, '')} `;
        }
        return text.startsWith('>') ? '> ' : '';
    };
    const findPrevNonBlankIndex = (startIndex) => {
        for (let index = startIndex; index >= 0; index--) {
            if (!isBlankLine(lines[index])) return index;
        }
        return -1;
    };
    const findNextNonBlankIndex = (startIndex) => {
        for (let index = startIndex; index < lines.length; index++) {
            if (!isBlankLine(lines[index])) return index;
        }
        return -1;
    };

    const nextLines = [];
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];

        if (isBareQuoteLine(line)) {
            nextLines.push(`${getQuoteMarkerPrefix(line) || '> '}`);
            continue;
        }

        if (isBlankLine(line)) {
            const prevIndex = findPrevNonBlankIndex(index - 1);
            const nextIndex = findNextNonBlankIndex(index + 1);
            if (prevIndex >= 0 && nextIndex >= 0 && isQuoteLine(lines[prevIndex]) && isQuoteLine(lines[nextIndex])) {
                nextLines.push(`${getQuoteMarkerPrefix(lines[prevIndex]) || getQuoteMarkerPrefix(lines[nextIndex]) || '> '}`);
                while (index + 1 < lines.length && (isBlankLine(lines[index + 1]) || isBareQuoteLine(lines[index + 1]))) {
                    index += 1;
                }
                continue;
            }
        }

        const emptyTaskMatch = String(line || '').match(/^(\s*)([-+*]|\d+\.)\s+\[([ xX])\]\s*$/);
        if (emptyTaskMatch) {
            nextLines.push(`${emptyTaskMatch[1]}${emptyTaskMatch[2]} [${emptyTaskMatch[3]}] `);
            continue;
        }

        nextLines.push(line);
    }

    return nextLines.join('\n');
}

function normalizePastedMarkdown(markdown) {
    return normalizeMarkdown(markdown).replace(/\u00a0/g, ' ');
}

function escapeHtmlText(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function splitMarkdownAroundImageSyntax(markdown) {
    const text = String(markdown || '');
    if (!text) {
        return [];
    }

    const parts = [];
    const imagePattern = /!\[([^\]]*)\]\(([^)]+)\)/g;
    let lastIndex = 0;
    let match = null;

    while ((match = imagePattern.exec(text)) !== null) {
        if (match.index > lastIndex) {
            parts.push({
                type: 'markdown',
                text: text.slice(lastIndex, match.index)
            });
        }

        parts.push({
            type: 'image',
            alt: match[1] || '',
            src: normalizeMarkdownUrlLike(match[2] || '')
        });
        lastIndex = imagePattern.lastIndex;
    }

    if (lastIndex < text.length) {
        parts.push({
            type: 'markdown',
            text: text.slice(lastIndex)
        });
    }

    return parts;
}

function shouldRenderStandaloneQuoteMarkdownAsHtml(markdown) {
    const normalized = normalizePastedMarkdown(markdown);
    const lines = normalized.split('\n');
    let hasQuoteLine = false;
    let hasBlankQuoteLine = false;

    for (const line of lines) {
        if (!String(line || '').trim()) {
            continue;
        }

        if (!/^\s*>/.test(String(line || ''))) {
            return false;
        }

        hasQuoteLine = true;
        if (/^\s*>\s*$/.test(String(line || ''))) {
            hasBlankQuoteLine = true;
        }
    }

    return hasQuoteLine && hasBlankQuoteLine;
}

function convertStandaloneQuoteMarkdownToHtml(markdown) {
    const normalized = normalizePastedMarkdown(markdown);
    const lines = normalized.split('\n');
    const paragraphs = [];
    let currentParagraphLines = [];

    const flushParagraph = () => {
        if (!currentParagraphLines.length) {
            return;
        }
        paragraphs.push(`<p>${currentParagraphLines.join('<br>')}</p>`);
        currentParagraphLines = [];
    };

    for (const line of lines) {
        const text = String(line || '');
        if (!text.trim()) {
            continue;
        }

        const bareQuoteMatch = text.match(/^\s*>\s*$/);
        if (bareQuoteMatch) {
            flushParagraph();
            continue;
        }

        const quoteMatch = text.match(/^\s*>\s?(.*)$/);
        if (!quoteMatch) {
            return '';
        }

        currentParagraphLines.push(escapeHtmlText(quoteMatch[1] || ''));
    }

    flushParagraph();
    if (!paragraphs.length) {
        return '';
    }

    return `<blockquote>${paragraphs.join('')}</blockquote>`;
}

function insertMarkdownWithImageFallback(editorInstance, markdown, { scrollIntoView = false } = {}) {
    const editor = editorInstance?.editor;
    if (!editor) {
        return false;
    }

    const normalizedMarkdown = normalizePastedMarkdown(markdown);
    if (!normalizedMarkdown) {
        return false;
    }

    if (shouldRenderStandaloneQuoteMarkdownAsHtml(normalizedMarkdown)) {
        const quoteHtml = convertStandaloneQuoteMarkdownToHtml(normalizedMarkdown);
        if (quoteHtml) {
            const didInsertQuoteHtml = editor.chain().focus(undefined, { scrollIntoView }).insertContent(quoteHtml).run();
            if (didInsertQuoteHtml) {
                return true;
            }
        }
    }

    const hasImageSyntax = /!\[[^\]]*]\([^)]+\)/.test(normalizedMarkdown);
    if (hasImageSyntax) {
        const parts = splitMarkdownAroundImageSyntax(normalizedMarkdown);
        if (parts.length) {
            let insertedAnyPart = false;

            for (const part of parts) {
                if (part.type === 'image') {
                    const didInsertImage = editor.chain().focus(undefined, { scrollIntoView }).insertContent({
                        type: 'image',
                        attrs: {
                            src: part.src,
                            alt: part.alt || 'image',
                            title: null
                        }
                    }).run();
                    if (didInsertImage) {
                        insertedAnyPart = true;
                        continue;
                    }

                    const fallbackImageText = `![${part.alt || 'image'}](${part.src || ''})`;
                    const didInsertImageText = editor.chain().focus(undefined, { scrollIntoView }).insertContent(fallbackImageText).run();
                    if (didInsertImageText) {
                        insertedAnyPart = true;
                    }
                    continue;
                }

                const chunkMarkdown = prepareMarkdownForEditorParsing(part.text || '');
                if (!chunkMarkdown) {
                    continue;
                }

                const didInsertChunk = editor.chain().focus(undefined, { scrollIntoView }).insertContent(chunkMarkdown, {
                    contentType: 'markdown'
                }).run();
                if (!didInsertChunk) {
                    const didInsertChunkText = editor.chain().focus(undefined, { scrollIntoView }).insertContent(part.text || '').run();
                    if (didInsertChunkText) {
                        insertedAnyPart = true;
                    }
                    continue;
                }

                insertedAnyPart = true;
            }

            if (insertedAnyPart) {
                return true;
            }
        }
    }

    const preparedMarkdown = prepareMarkdownForEditorParsing(normalizedMarkdown);
    const didInsertMarkdown = editor.chain().focus(undefined, { scrollIntoView }).insertContent(preparedMarkdown, {
        contentType: 'markdown'
    }).run();
    if (didInsertMarkdown) {
        return true;
    }

    const didInsertPlainText = editor.chain().focus(undefined, { scrollIntoView }).insertContent(normalizedMarkdown).run();
    if (didInsertPlainText) {
        if (typeof editorInstance.setValue === 'function') {
            editorInstance.setValue(editorInstance.getValue?.() || normalizedMarkdown, {
                forceRebuild: true,
                preserveSelection: true,
                preserveViewport: true
            });
        }
        return true;
    }

    return editor.chain().focus(undefined, { scrollIntoView }).insertContent({
        type: 'text',
        text: normalizedMarkdown
    }).run();
}

function createInlineMathPasteContent(schema, text, activeMarks = []) {
    const source = String(text || '');
    const mathType = schema.nodes.kangarooInlineMath;
    if (!mathType || !source) {
        return source ? [schema.text(source, activeMarks)] : [];
    }

    const content = [];
    let cursor = 0;
    while (cursor < source.length) {
        const token = findNextInlineMathToken(source, cursor);
        if (!token) {
            content.push(schema.text(source.slice(cursor), activeMarks));
            break;
        }
        if (token.index > cursor) {
            content.push(schema.text(source.slice(cursor, token.index), activeMarks));
        }
        content.push(mathType.create({
            latex: token.latex,
            delimiter: token.delimiter
        }));
        cursor = token.index + token.raw.length;
    }
    return content;
}

function readPastedBlockMath(lines, startIndex) {
    const firstLine = String(lines[startIndex] || '');
    const trimmed = firstLine.trim();
    const variants = [
        { open: '\\[', close: '\\]', delimiter: 'bracket' },
        { open: '$$', close: '$$', delimiter: 'dollar' }
    ];

    for (const variant of variants) {
        if (!trimmed.startsWith(variant.open)) continue;
        const remainder = trimmed.slice(variant.open.length);
        if (remainder.endsWith(variant.close) && remainder.length > variant.close.length) {
            const latex = remainder.slice(0, -variant.close.length).trim();
            if (latex) {
                return { latex, delimiter: variant.delimiter, endIndex: startIndex };
            }
        }
        if (remainder.trim()) continue;

        for (let index = startIndex + 1; index < lines.length; index++) {
            if (String(lines[index] || '').trim() !== variant.close) continue;
            const latex = lines.slice(startIndex + 1, index).join('\n').trim();
            if (!latex) return null;
            return { latex, delimiter: variant.delimiter, endIndex: index };
        }
    }

    return null;
}

function createPlainTextPasteBlocks(schema, text, activeMarks = []) {
    const paragraphType = schema.nodes.paragraph;
    if (!paragraphType) return [];
    const blockMathType = schema.nodes.kangarooBlockMath;
    const lines = String(text || '').split('\n');
    const blocks = [];

    for (let index = 0; index < lines.length; index++) {
        const blockMath = blockMathType ? readPastedBlockMath(lines, index) : null;
        if (blockMath) {
            blocks.push(blockMathType.create({
                latex: blockMath.latex,
                delimiter: blockMath.delimiter
            }));
            index = blockMath.endIndex;
            continue;
        }

        const inlineContent = createInlineMathPasteContent(schema, lines[index], activeMarks);
        blocks.push(paragraphType.create(null, inlineContent.length ? inlineContent : null));
    }

    return blocks;
}

function insertPlainTextIntoEditor(editorInstance, text, { scrollIntoView = false } = {}) {
    const editor = editorInstance?.editor;
    const normalizedText = String(text ?? '').replace(/\r\n?/g, '\n');
    if (!editor || !normalizedText) {
        return false;
    }

    const { state, view } = editor;
    const selection = state?.selection;
    const schema = state?.schema;
    if (!selection || !schema || !view) {
        return false;
    }

    try {
        let slice;
        if (selection.$from?.parent?.type?.spec?.code) {
            slice = new Slice(Fragment.from(schema.text(normalizedText)), 0, 0);
        } else {
            const activeMarks = selection.$from?.marks?.() || [];
            const blocks = createPlainTextPasteBlocks(schema, normalizedText, activeMarks);
            if (!blocks.length) return false;
            slice = Slice.maxOpen(Fragment.fromArray(blocks), true);
        }

        let transaction = state.tr
            .replaceSelection(slice)
            .setMeta('paste', true)
            .setMeta('uiEvent', 'paste');
        if (scrollIntoView) {
            transaction = transaction.scrollIntoView();
        }
        editorInstance.suppressNextMarkdownImageConversion = true;
        view.dispatch(transaction);
        return true;
    } catch {
        return false;
    }
}

function toggleUnifiedCodeBlock(editor) {
    const state = editor?.state;
    const view = editor?.view;
    const codeBlockType = state?.schema?.nodes?.codeBlock;
    const paragraphType = state?.schema?.nodes?.paragraph;
    const selection = state?.selection;
    if (!state || !view || !codeBlockType || !paragraphType || !selection) {
        return false;
    }

    const selectedBlocks = [];
    state.doc.forEach((node, offset) => {
        const nodeFrom = offset;
        const nodeTo = offset + node.nodeSize;
        const intersectsSelection = selection.empty
            ? selection.from > nodeFrom && selection.from < nodeTo
            : nodeTo > selection.from && nodeFrom < selection.to;
        if (intersectsSelection) {
            selectedBlocks.push({ node, from: nodeFrom, to: nodeTo });
        }
    });
    if (!selectedBlocks.length) {
        return false;
    }

    const rangeFrom = selectedBlocks[0].from;
    const rangeTo = selectedBlocks[selectedBlocks.length - 1].to;
    const allCodeBlocks = selectedBlocks.every((entry) => entry.node.type === codeBlockType);
    let transaction = state.tr;

    if (allCodeBlocks) {
        const paragraphEntries = [];
        for (const block of selectedBlocks) {
            const blockText = String(block.node.textContent || '');
            for (const line of blockText.split('\n')) {
                paragraphEntries.push({
                    text: line,
                    node: paragraphType.create(null, line ? state.schema.text(line) : null)
                });
            }
        }

        const replacement = Fragment.fromArray(paragraphEntries.map((entry) => entry.node));
        let cursorTarget = rangeFrom + 1;
        if (selection.empty) {
            const cursorBlockIndex = Math.max(
                selectedBlocks.findIndex((entry) => selection.from > entry.from && selection.from < entry.to),
                0
            );
            const cursorBlock = selectedBlocks[cursorBlockIndex];
            const cursorOffset = Math.max(
                0,
                Math.min(selection.from - cursorBlock.from - 1, cursorBlock.node.textContent.length)
            );
            const textBeforeCursor = cursorBlock.node.textContent.slice(0, cursorOffset);
            const cursorLineIndex = (textBeforeCursor.match(/\n/g) || []).length;
            const cursorColumn = textBeforeCursor.length - (textBeforeCursor.lastIndexOf('\n') + 1);
            const precedingLineCount = selectedBlocks
                .slice(0, cursorBlockIndex)
                .reduce((count, entry) => count + String(entry.node.textContent || '').split('\n').length, 0);
            const targetParagraphIndex = precedingLineCount + cursorLineIndex;

            let paragraphPos = rangeFrom;
            for (let index = 0; index < targetParagraphIndex; index++) {
                paragraphPos += paragraphEntries[index].node.nodeSize;
            }
            const targetLine = paragraphEntries[targetParagraphIndex]?.text || '';
            cursorTarget = paragraphPos + 1 + Math.min(cursorColumn, targetLine.length);
        }

        transaction = transaction.replaceWith(rangeFrom, rangeTo, replacement);
        if (selection.empty) {
            transaction = transaction.setSelection(TextSelection.create(transaction.doc, cursorTarget));
        } else {
            const selectionFrom = rangeFrom + 1;
            const selectionTo = Math.max(selectionFrom, rangeFrom + replacement.size - 1);
            transaction = transaction.setSelection(TextSelection.between(
                transaction.doc.resolve(selectionFrom),
                transaction.doc.resolve(selectionTo)
            ));
        }
    } else {
        const blockTexts = selectedBlocks.map((entry) => entry.node.textBetween(
            0,
            entry.node.content.size,
            '\n',
            '\n'
        ));
        const combinedText = blockTexts.join('\n');
        const codeBlock = codeBlockType.create(
            null,
            combinedText ? state.schema.text(combinedText) : null
        );
        let codeCursorOffset = 0;
        if (selection.empty) {
            const cursorBlockIndex = Math.max(
                selectedBlocks.findIndex((entry) => selection.from > entry.from && selection.from < entry.to),
                0
            );
            codeCursorOffset = blockTexts
                .slice(0, cursorBlockIndex)
                .reduce((length, value) => length + value.length + 1, 0);
            codeCursorOffset += Math.max(
                0,
                Math.min(
                    selection.from - selectedBlocks[cursorBlockIndex].from - 1,
                    blockTexts[cursorBlockIndex].length
                )
            );
        }

        transaction = transaction.replaceWith(rangeFrom, rangeTo, codeBlock);
        const codeStart = rangeFrom + 1;
        if (selection.empty) {
            transaction = transaction.setSelection(TextSelection.create(
                transaction.doc,
                codeStart + Math.min(codeCursorOffset, combinedText.length)
            ));
        } else {
            transaction = transaction.setSelection(TextSelection.create(
                transaction.doc,
                codeStart,
                codeStart + combinedText.length
            ));
        }
    }

    view.dispatch(transaction.scrollIntoView());
    editor.commands.focus(undefined, { scrollIntoView: false });
    return true;
}

function getSelectedInlineMathNode(selection) {
    return selection instanceof NodeSelection && selection.node?.type?.name === 'kangarooInlineMath'
        ? selection.node
        : null;
}

function getInlineMathSourceSelection(state) {
    const selection = state?.selection;
    if (!selection || selection.empty || !selection.$from?.sameParent?.(selection.$to) || !selection.$from.parent?.isTextblock) {
        return null;
    }

    let containsInlineAtom = false;
    state.doc.nodesBetween(selection.from, selection.to, (node) => {
        if (node.isInline && !node.isText) {
            containsInlineAtom = true;
            return false;
        }
        return !containsInlineAtom;
    });
    if (containsInlineAtom) return null;

    const latex = state.doc.textBetween(selection.from, selection.to, '', '');
    if (!latex.trim() || /[\r\n]/.test(latex)) return null;
    return { from: selection.from, to: selection.to, latex };
}

function canToggleUnifiedInlineMath(editor) {
    const state = editor?.state;
    const selection = state?.selection;
    if (!state?.schema?.nodes?.kangarooInlineMath || !selection) return false;
    if (getSelectedInlineMathNode(selection)) return true;
    if (selection.empty) {
        return !!selection.$from.parent?.isTextblock
            && selection.$from.parent.canReplaceWith(selection.$from.index(), selection.$from.index(), state.schema.nodes.kangarooInlineMath);
    }

    // Toolbar state is refreshed for every selection change. Keep this check
    // structural; the command validates the selected text when clicked.
    return !selection.empty
        && selection.$from?.sameParent?.(selection.$to)
        && selection.$from.parent?.isTextblock;
}

function toggleUnifiedInlineMath(editor) {
    const state = editor?.state;
    const view = editor?.view;
    const mathType = state?.schema?.nodes?.kangarooInlineMath;
    if (!state || !view || !mathType || !state.selection) return false;

    if (state.selection.empty) return openNewMathEditor(editor, false);

    let transaction = state.tr;
    const selectedMathNode = getSelectedInlineMathNode(state.selection);
    if (selectedMathNode) {
        const from = state.selection.from;
        const latex = String(selectedMathNode.attrs?.latex || '');
        transaction = transaction.replaceWith(
            state.selection.from,
            state.selection.to,
            latex ? state.schema.text(latex) : Fragment.empty
        );
        if (latex) {
            transaction = transaction.setSelection(TextSelection.create(transaction.doc, from, from + latex.length));
        } else {
            transaction = transaction.setSelection(Selection.near(transaction.doc.resolve(from), 1));
        }
    } else {
        const sourceSelection = getInlineMathSourceSelection(state);
        if (!sourceSelection) return false;
        const mathNode = mathType.create({
            latex: sourceSelection.latex,
            delimiter: 'bracket'
        });
        transaction = transaction.replaceWith(sourceSelection.from, sourceSelection.to, mathNode);
        transaction = transaction.setSelection(NodeSelection.create(transaction.doc, sourceSelection.from));
    }

    view.dispatch(transaction.scrollIntoView());
    editor.commands.focus(undefined, { scrollIntoView: false });
    return true;
}

function getSelectedMathBlockRange(state) {
    const selection = state?.selection;
    if (!selection || !state?.doc || typeof selection.$from?.blockRange !== 'function') return null;

    const blockRange = selection.$from.blockRange(selection.$to);
    if (!blockRange) return null;

    const selectedBlocks = [];
    let from = blockRange.start;
    for (let index = blockRange.startIndex; index < blockRange.endIndex; index++) {
        const node = blockRange.parent.child(index);
        const to = from + node.nodeSize;
        selectedBlocks.push({ node, from, to });
        from = to;
    }
    return selectedBlocks.length
        ? { blocks: selectedBlocks, from: blockRange.start, to: blockRange.end }
        : null;
}

function isPlainTextMathParagraph(node) {
    if (node?.type?.name !== 'paragraph') return false;
    let containsInlineAtom = false;
    node.descendants((child) => {
        if (child.isInline && !child.isText) {
            containsInlineAtom = true;
            return false;
        }
        return !containsInlineAtom;
    });
    return !containsInlineAtom;
}

function canToggleUnifiedBlockMath(editor, selectedBlocks = null) {
    const state = editor?.state;
    const blockMathType = state?.schema?.nodes?.kangarooBlockMath;
    if (!state || !blockMathType || !state.selection) return false;

    const blocks = selectedBlocks || getSelectedMathBlockRange(state)?.blocks || [];
    if (!blocks.length) return false;
    if (blocks.every(({ node }) => node.type === blockMathType)) return true;
    if (state.selection.empty && blocks.length === 1 && blocks[0].node.type.name === 'paragraph'
        && blocks[0].node.content.size === 0) return true;

    // Avoid walking paragraph descendants or building the selected LaTeX on
    // every toolbar refresh. toggleUnifiedBlockMath performs strict validation
    // and extracts the text only after the user clicks the button.
    return blocks.every(({ node }) => node?.type?.name === 'paragraph')
        && blocks.some(({ node }) => node.content.size > 0);
}

function toggleUnifiedBlockMath(editor) {
    const state = editor?.state;
    const view = editor?.view;
    const blockMathType = state?.schema?.nodes?.kangarooBlockMath;
    const paragraphType = state?.schema?.nodes?.paragraph;
    if (!state || !view || !blockMathType || !paragraphType || !state.selection) return false;

    const selectedRange = getSelectedMathBlockRange(state);
    const selectedBlocks = selectedRange?.blocks || [];
    if (!selectedBlocks.length) return false;
    if (state.selection.empty && selectedBlocks.length === 1
        && selectedBlocks[0].node.type.name === 'paragraph' && selectedBlocks[0].node.content.size === 0) {
        return openNewMathEditor(editor, true, selectedRange);
    }

    const allBlockMath = selectedBlocks.every(({ node }) => node.type === blockMathType);
    const allPlainParagraphs = selectedBlocks.every(({ node }) => isPlainTextMathParagraph(node));
    if (!allBlockMath && !allPlainParagraphs) return false;

    const rangeFrom = selectedRange.from;
    const rangeTo = selectedRange.to;
    let transaction = state.tr;

    if (allBlockMath) {
        const restoredParagraphs = [];
        for (const { node } of selectedBlocks) {
            for (const line of String(node.attrs?.latex || '').split('\n')) {
                restoredParagraphs.push(paragraphType.create(null, line ? state.schema.text(line) : null));
            }
        }
        const replacement = Fragment.fromArray(restoredParagraphs);
        transaction = transaction.replaceWith(rangeFrom, rangeTo, replacement);

        const selectionFrom = rangeFrom + 1;
        const selectionTo = Math.max(selectionFrom, rangeFrom + replacement.size - 1);
        if (selectionTo > selectionFrom) {
            transaction = transaction.setSelection(TextSelection.between(
                transaction.doc.resolve(selectionFrom),
                transaction.doc.resolve(selectionTo)
            ));
        } else {
            transaction = transaction.setSelection(Selection.near(transaction.doc.resolve(selectionFrom), 1));
        }
    } else {
        const blockTexts = selectedBlocks.map(({ node }) => node.textBetween(
            0,
            node.content.size,
            '\n',
            '\n'
        ));
        const latex = blockTexts.join('\n');
        if (!latex.trim()) return false;

        transaction = transaction.replaceWith(rangeFrom, rangeTo, blockMathType.create({
            latex,
            delimiter: 'bracket'
        }));
        transaction = transaction.setSelection(NodeSelection.create(transaction.doc, rangeFrom));
    }

    view.dispatch(transaction.scrollIntoView());
    editor.commands.focus(undefined, { scrollIntoView: false });
    return true;
}

function openNewMathEditor(editor, displayMode, blockRange = null) {
    const state = editor.state;
    const originalDoc = state.doc;
    const selection = state.selection;
    const anchor = document.getElementById(displayMode ? 'block-math-toolbar-button' : 'inline-math-toolbar-button') || editor.view.dom;
    return !!openMathEditor({
        anchor,
        latex: '',
        delimiter: 'bracket',
        displayMode,
        editor,
        onConfirm: ({ latex, delimiter }) => {
            if (editor.state.doc !== originalDoc) return false;
            const type = editor.state.schema.nodes[displayMode ? 'kangarooBlockMath' : 'kangarooInlineMath'];
            const node = type.create({ latex, delimiter });
            let tr = closeHistory(editor.state.tr);
            const pos = displayMode ? blockRange.from : selection.from;
            tr = displayMode ? tr.replaceWith(blockRange.from, blockRange.to, node) : tr.replaceWith(pos, pos, node);
            tr = tr.setSelection(NodeSelection.create(tr.doc, pos));
            editor.view.dispatch(tr.scrollIntoView());
            return true;
        }
    });
}

function escapeHtmlAttribute(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function getLinkDisplayMeta(href, bundlePath = null) {
    const rawHref = normalizeLinkHref(href);
    if (!rawHref) {
        return {
            kind: 'link',
            icon: '↗',
            badge: wt('链接'),
            title: '',
            absolutePath: ''
        };
    }

    if (/^(https?:|mailto:)/i.test(rawHref)) {
        return {
            kind: 'link',
            icon: '↗',
            badge: wt('链接'),
            title: rawHref,
            absolutePath: ''
        };
    }

    if (rawHref.startsWith('#')) {
        return {
            kind: 'link',
            icon: '§',
            badge: wt('锚点'),
            title: rawHref,
            absolutePath: ''
        };
    }

    const absolutePath = resolveLocalHref(rawHref, bundlePath);
    if (!absolutePath) {
        return {
            kind: 'link',
            icon: '↗',
            badge: wt('链接'),
            title: rawHref,
            absolutePath: ''
        };
    }

    try {
        if (fs.existsSync(absolutePath)) {
            const stat = fs.statSync(absolutePath);
            const isAttachment = /(?:^|\/)attachments\//i.test(rawHref);
            const isBundleLocalPdf = Boolean(
                bundlePath
                && stat.isFile()
                && /\.pdf$/i.test(absolutePath)
                && (() => {
                    try {
                        const normalizedBundlePath = path.resolve(String(bundlePath));
                        const normalizedAbsolutePath = path.resolve(absolutePath);
                        const relativePath = path.relative(normalizedBundlePath, normalizedAbsolutePath);
                        return Boolean(relativePath) && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
                    } catch {
                        return false;
                    }
                })()
            );
            if (stat.isDirectory()) {
                return {
                    kind: isAttachment ? 'attachment-folder' : 'folder',
                    icon: '📁',
                    badge: wt('文件夹'),
                    title: absolutePath,
                    absolutePath
                };
            }

            if ((isAttachment && isPdfAttachmentHref(rawHref)) || isBundleLocalPdf) {
                return {
                    kind: 'attachment-pdf',
                    icon: '📕',
                    badge: 'PDF',
                    title: absolutePath,
                    absolutePath
                };
            }

            return {
                kind: isAttachment ? 'attachment-file' : 'file',
                icon: '📄',
                badge: getFileTypeLabel(absolutePath),
                title: absolutePath,
                absolutePath
            };
        }
    } catch {
        return {
            kind: 'missing',
            icon: '⚠',
            badge: wt('缺失'),
            title: rawHref,
            absolutePath: ''
        };
    }

    return {
        kind: /attachments\//i.test(rawHref) ? 'attachment-missing' : 'missing',
        icon: '⚠',
        badge: /attachments\//i.test(rawHref) ? wt('缺失') : wt('链接'),
        title: rawHref,
        absolutePath: ''
    };
}

function resolveLocalHref(href, bundlePath = null) {
    const rawHref = normalizeLinkHref(href);
    if (!rawHref) return null;

    if (/^file:/i.test(rawHref)) {
        try {
            return fileURLToPath(rawHref);
        } catch {
            return null;
        }
    }

    if (/^(https?:|mailto:|#)/i.test(rawHref)) {
        return null;
    }

    if (path.isAbsolute(rawHref)) {
        return rawHref;
    }

    if (bundlePath) {
        return path.resolve(bundlePath, rawHref);
    }

    return path.resolve(rawHref);
}

function normalizeLinkHref(href) {
    let value = stripMarkdownAngleBrackets(String(href || '').trim());
    if (!value) return '';

    const webUrlMatch = value.match(/^(https?:)\/(?!\/)(.*)$/i);
    if (webUrlMatch) {
        value = `${webUrlMatch[1]}//${webUrlMatch[2]}`;
    }

    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/i.test(value)) {
        try {
            return decodeURI(value);
        } catch {
            return value;
        }
    }

    return value
        .replace(/\\/g, '/')
        .split('/')
        .map((segment) => {
            try {
                return decodeURIComponent(segment);
            } catch {
                return segment;
            }
        })
        .join('/');
}

function getPlainTextLinkSelection(editor) {
    const state = editor?.state;
    const selection = state?.selection;
    if (!state?.doc || !selection || selection.empty) return null;

    const text = state.doc.textBetween(selection.from, selection.to, '\n', '\0');
    if (!text || text !== text.trim() || text.includes('\n') || text.includes('\0')) {
        return null;
    }

    return {
        from: selection.from,
        to: selection.to,
        label: text,
        href: text
    };
}

function convertPlainTextSelectionToLink(editor) {
    const selection = getPlainTextLinkSelection(editor);
    const linkMark = editor?.state?.schema?.marks?.link;
    if (!selection || !linkMark) return false;

    const source = composeEditableMarkdownLinkSource(selection.label, selection.href);
    let tr = editor.state.tr.insertText(source, selection.from, selection.to);
    const linkEnd = selection.from + source.length;
    tr = tr.removeMark(selection.from, linkEnd, linkMark);
    tr = tr.addMark(selection.from, linkEnd, linkMark.create({
        href: selection.href,
        title: null
    }));
    tr = tr.setSelection(TextSelection.create(tr.doc, selection.from, linkEnd));
    editor.view.dispatch(tr);
    editor.view.focus?.();
    return true;
}

function serializeMarkdownHref(href) {
    const normalized = String(href || '').trim();
    if (!normalized) return '';

    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/i.test(normalized) || normalized.startsWith('#')) {
        return normalized;
    }

    return normalized
        .replace(/\\/g, '/')
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
}

function escapeMarkdownLinkLabel(text) {
    return String(text || '').replace(/([\\\[\]])/g, '\\$1');
}

function unescapeMarkdownLinkLabel(text) {
    return String(text || '').replace(/\\([\[\]\\])/g, '$1');
}

function escapeMarkdownTitle(text) {
    return String(text || '').replace(/(["\\])/g, '\\$1');
}

function clampPdfPreviewWidth(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
        return 560;
    }

    return Math.max(260, Math.min(1600, Math.round(numeric)));
}

async function resolvePdfPreviewCacheKey(src) {
    const normalized = String(src || '').trim();
    if (!normalized) {
        return '';
    }

    if (/^file:/i.test(normalized)) {
        try {
            const filePath = fileURLToPath(normalized);
            const stat = await fs.promises.stat(filePath);
            return `file:${filePath}|${stat.mtimeMs}|${stat.size}`;
        } catch {
            return normalized;
        }
    }

    return normalized;
}

function resolvePdfPreviewCacheKeySync(src) {
    const normalized = String(src || '').trim();
    if (!normalized) {
        return '';
    }

    if (/^file:/i.test(normalized)) {
        try {
            const filePath = fileURLToPath(normalized);
            const stat = fs.statSync(filePath);
            return `file:${filePath}|${stat.mtimeMs}|${stat.size}`;
        } catch {
            return normalized;
        }
    }

    return normalized;
}

function getPdfPreviewBitmapCacheKey(src, widthHint = 560) {
    const normalized = normalizePdfPreviewDataSource(src);
    if (!normalized) {
        return '';
    }

    const sourceCacheKey = resolvePdfPreviewCacheKeySync(normalized);
    if (!sourceCacheKey) {
        return '';
    }

    return `v:${PDF_PREVIEW_CACHE_VERSION}|${sourceCacheKey}|w:${clampPdfPreviewWidth(widthHint)}`;
}

function getPdfPreviewDiskCacheDirSync() {
    if (pdfPreviewDiskCacheDir) {
        return pdfPreviewDiskCacheDir;
    }

    try {
        if (typeof ipcRenderer.sendSync === 'function') {
            const dir = ipcRenderer.sendSync('cache:getPdfPreviewCacheDirSync');
            if (dir) {
                pdfPreviewDiskCacheDir = String(dir);
                return pdfPreviewDiskCacheDir;
            }
        }
    } catch {
        // Fall back to the async IPC path below.
    }

    return '';
}

async function getPdfPreviewDiskCacheDir() {
    if (pdfPreviewDiskCacheDir) {
        return pdfPreviewDiskCacheDir;
    }

    if (!pdfPreviewDiskCacheDirPromise) {
        pdfPreviewDiskCacheDirPromise = ipcRenderer.invoke('cache:getPdfPreviewCacheDir')
            .then((dir) => {
                pdfPreviewDiskCacheDir = dir ? String(dir) : '';
                return pdfPreviewDiskCacheDir;
            })
            .catch(() => '');
    }

    return pdfPreviewDiskCacheDirPromise;
}

function getPdfPreviewDiskCachePaths(cacheKey, cacheDir = getPdfPreviewDiskCacheDirSync()) {
    if (!cacheKey || !cacheDir) {
        return null;
    }

    const fileName = crypto.createHash('sha256').update(cacheKey).digest('hex');
    return {
        imagePath: path.join(cacheDir, `${fileName}.png`),
        metadataPath: path.join(cacheDir, `${fileName}.json`)
    };
}

function dataUrlToPngBuffer(dataUrl) {
    const match = String(dataUrl || '').match(/^data:image\/png;base64,(.+)$/i);
    if (!match) {
        return null;
    }

    try {
        return Buffer.from(match[1], 'base64');
    } catch {
        return null;
    }
}

function loadPdfPreviewBitmapFromDisk(cacheKey, cacheDir = getPdfPreviewDiskCacheDirSync()) {
    const paths = getPdfPreviewDiskCachePaths(cacheKey, cacheDir);
    if (!paths) {
        return null;
    }

    try {
        if (!fs.existsSync(paths.imagePath) || !fs.existsSync(paths.metadataPath)) {
            return null;
        }

        const metadata = JSON.parse(fs.readFileSync(paths.metadataPath, 'utf-8'));
        const imageBytes = fs.readFileSync(paths.imagePath);
        if (!imageBytes.length) {
            return null;
        }

        return {
            dataUrl: `data:image/png;base64,${imageBytes.toString('base64')}`,
            aspectRatio: metadata?.aspectRatio || ''
        };
    } catch {
        return null;
    }
}

async function loadPdfPreviewBitmapFromDiskAsync(cacheKey) {
    const cacheDir = await getPdfPreviewDiskCacheDir();
    return loadPdfPreviewBitmapFromDisk(cacheKey, cacheDir);
}

async function rememberPdfPreviewBitmapOnDisk(cacheKey, result) {
    if (!cacheKey || !result?.dataUrl) {
        return;
    }

    const cacheDir = await getPdfPreviewDiskCacheDir();
    const paths = getPdfPreviewDiskCachePaths(cacheKey, cacheDir);
    const imageBuffer = dataUrlToPngBuffer(result.dataUrl);
    if (!paths || !imageBuffer) {
        return;
    }

    try {
        await fs.promises.mkdir(cacheDir, { recursive: true });
        await fs.promises.writeFile(paths.imagePath, imageBuffer);
        await fs.promises.writeFile(paths.metadataPath, `${JSON.stringify({
            cacheKey,
            aspectRatio: result.aspectRatio || '',
            updatedAt: new Date().toISOString()
        })}\n`, 'utf-8');
        void prunePdfPreviewDiskCache(cacheDir);
    } catch {
        // Disk cache is an optimization only.
    }
}

async function prunePdfPreviewDiskCache(cacheDir) {
    if (!cacheDir) {
        return;
    }

    try {
        const entries = await fs.promises.readdir(cacheDir, { withFileTypes: true });
        const pngFiles = [];
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.png')) {
                continue;
            }

            const imagePath = path.join(cacheDir, entry.name);
            const stat = await fs.promises.stat(imagePath);
            pngFiles.push({
                imagePath,
                metadataPath: imagePath.replace(/\.png$/i, '.json'),
                mtimeMs: stat.mtimeMs
            });
        }

        if (pngFiles.length <= PDF_PREVIEW_DISK_CACHE_LIMIT) {
            return;
        }

        pngFiles.sort((left, right) => left.mtimeMs - right.mtimeMs);
        const staleFiles = pngFiles.slice(0, pngFiles.length - PDF_PREVIEW_DISK_CACHE_LIMIT);
        await Promise.all(staleFiles.flatMap((entry) => [
            fs.promises.rm(entry.imagePath, { force: true }),
            fs.promises.rm(entry.metadataPath, { force: true })
        ]));
    } catch {
        // Cache pruning should never affect editing.
    }
}

function rememberPdfPreviewBitmap(cacheKey, result) {
    if (!cacheKey || !result?.dataUrl) {
        return;
    }

    if (pdfPreviewBitmapCache.has(cacheKey)) {
        pdfPreviewBitmapCache.delete(cacheKey);
    }
    pdfPreviewBitmapCache.set(cacheKey, result);

    while (pdfPreviewBitmapCache.size > PDF_PREVIEW_BITMAP_CACHE_LIMIT) {
        const oldestKey = pdfPreviewBitmapCache.keys().next().value;
        if (!oldestKey) break;
        pdfPreviewBitmapCache.delete(oldestKey);
    }
}

function getCachedPdfPreviewBitmap(src, widthHint = 560) {
    const cacheKey = getPdfPreviewBitmapCacheKey(src, widthHint);
    if (!cacheKey) {
        return null;
    }

    let result = null;
    if (pdfPreviewBitmapCache.has(cacheKey)) {
        result = pdfPreviewBitmapCache.get(cacheKey);
        pdfPreviewBitmapCache.delete(cacheKey);
        pdfPreviewBitmapCache.set(cacheKey, result);
        return result || null;
    }

    result = loadPdfPreviewBitmapFromDisk(cacheKey);
    if (result) {
        rememberPdfPreviewBitmap(cacheKey, result);
    }
    return result || null;
}

function applyPdfPreviewBitmap(preview, pdfElement, pdfViewer, source) {
    if (!preview?.dataUrl || !pdfElement || !pdfViewer) {
        return false;
    }

    if (preview.aspectRatio) {
        pdfViewer.style.aspectRatio = preview.aspectRatio;
        pdfElement.style.aspectRatio = preview.aspectRatio;
    }
    pdfElement.style.display = 'block';
    if (pdfElement.getAttribute('src') !== preview.dataUrl) {
        pdfElement.setAttribute('src', preview.dataUrl);
    }
    pdfElement.dataset.kangarooPdfPreviewSource = source || '';
    pdfViewer.removeAttribute('data-pdf-fallback');
    return true;
}

function decodePdfDataUrl(src) {
    const normalized = String(src || '').trim();
    if (!normalized.startsWith('data:')) {
        return null;
    }

    const commaIndex = normalized.indexOf(',');
    if (commaIndex < 0) {
        return null;
    }

    const meta = normalized.slice(5, commaIndex);
    const data = normalized.slice(commaIndex + 1);
    const isBase64 = /;base64(?:;|$)/i.test(meta);

    try {
        return Buffer.from(isBase64 ? data : decodeURIComponent(data), isBase64 ? 'base64' : 'utf8');
    } catch {
        return null;
    }
}

async function loadPdfPreviewBytes(src) {
    const normalized = normalizePdfPreviewDataSource(src);
    if (!normalized) {
        return null;
    }

    const dataUrlBytes = decodePdfDataUrl(normalized);
    if (dataUrlBytes) {
        return dataUrlBytes;
    }

    if (/^file:/i.test(normalized)) {
        try {
            return await fs.promises.readFile(fileURLToPath(normalized));
        } catch {
            return null;
        }
    }

    if (/^https?:/i.test(normalized)) {
        try {
            const response = await fetch(normalized);
            if (!response.ok) {
                return null;
            }
            return Buffer.from(await response.arrayBuffer());
        } catch {
            return null;
        }
    }

    try {
        return await fs.promises.readFile(normalized);
    } catch {
        return null;
    }
}

function decodePreviewImageDataUrl(dataUrl) {
    const NativeImage = typeof window !== 'undefined' ? window.Image : null;
    if (!dataUrl || typeof NativeImage !== 'function') {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        const image = new NativeImage();
        let settled = false;
        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            resolve();
        };

        image.onload = finish;
        image.onerror = finish;
        image.src = dataUrl;

        if (typeof image.decode === 'function') {
            image.decode().then(finish).catch(finish);
        }
    });
}

async function renderPdfPreviewBitmap(src, widthHint = 560) {
    const normalized = normalizePdfPreviewDataSource(src);
    if (!normalized) {
        return null;
    }

    const cachedPreview = getCachedPdfPreviewBitmap(normalized, widthHint);
    if (cachedPreview) {
        return cachedPreview;
    }

    const sourceCacheKey = await resolvePdfPreviewCacheKey(normalized);
    if (!sourceCacheKey) {
        return null;
    }
    const targetWidth = clampPdfPreviewWidth(widthHint);
    const cacheKey = `v:${PDF_PREVIEW_CACHE_VERSION}|${sourceCacheKey}|w:${targetWidth}`;

    if (pdfPreviewBitmapCache.has(cacheKey)) {
        return getCachedPdfPreviewBitmap(normalized, targetWidth) || pdfPreviewBitmapCache.get(cacheKey);
    }

    const diskPreview = await loadPdfPreviewBitmapFromDiskAsync(cacheKey);
    if (diskPreview) {
        rememberPdfPreviewBitmap(cacheKey, diskPreview);
        return diskPreview;
    }

    if (pdfPreviewBitmapPromiseCache.has(cacheKey)) {
        return pdfPreviewBitmapPromiseCache.get(cacheKey);
    }

    const promise = (async () => {
        const pdfLib = await getPdfjsLib();
        if (!pdfLib) {
            return null;
        }

        const pdfBytes = normalizePdfJsData(await loadPdfPreviewBytes(normalized));
        if (!pdfBytes?.byteLength) {
            return null;
        }

        const loadingTask = pdfLib.getDocument(getPdfJsDocumentOptions(pdfBytes));

        try {
            const pdfDocument = await loadingTask.promise;
            const page = await pdfDocument.getPage(1);
            const operatorList = await page.getOperatorList();
            if (!operatorList?.fnArray?.length) {
                throw new Error(wt('PDF 第一页没有可渲染内容。'));
            }
            const baseViewport = page.getViewport({ scale: 1 });
            const naturalWidth = Math.max(baseViewport.width, 1);
            const naturalHeight = Math.max(baseViewport.height, 1);
            const devicePixelRatio = Number.isFinite(window.devicePixelRatio) ? Math.max(1, Math.min(3, window.devicePixelRatio)) : 1;
            const renderScale = (targetWidth / naturalWidth) * devicePixelRatio;
            const viewport = page.getViewport({ scale: renderScale });
            const canvas = document.createElement('canvas');
            const context = canvas.getContext('2d', { alpha: false });

            if (!context) {
                return null;
            }

            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, canvas.width, canvas.height);

            await page.render({
                canvasContext: context,
                viewport
            }).promise;

            const result = {
                dataUrl: canvas.toDataURL('image/png'),
                aspectRatio: `${naturalWidth} / ${naturalHeight}`
            };

            rememberPdfPreviewBitmap(cacheKey, result);
            void rememberPdfPreviewBitmapOnDisk(cacheKey, result);
            return result;
        } finally {
            await loadingTask.destroy().catch(() => {});
        }
    })();

    pdfPreviewBitmapPromiseCache.set(cacheKey, promise);

    try {
        return await promise;
    } finally {
        pdfPreviewBitmapPromiseCache.delete(cacheKey);
    }
}

function getAttachmentIdentityFromPath(targetPath) {
    try {
        const stat = fs.statSync(targetPath);
        const dev = stat?.dev;
        const ino = stat?.ino;
        if ((typeof dev === 'number' || typeof dev === 'bigint') && (typeof ino === 'number' || typeof ino === 'bigint')) {
            if (String(ino) === '0') {
                return null;
            }
            return `${String(dev)}:${String(ino)}`;
        }
    } catch {
        return null;
    }

    return null;
}

function parseAttachmentIdentityFromTitle(title) {
    const match = String(title || '').match(/\[kangaroo-attachment-id=([^\]]+)\]/i);
    return match?.[1]?.trim() || null;
}

function stripAttachmentIdentityFromTitle(title) {
    const stripped = String(title || '').replace(/\s*\[kangaroo-attachment-id=[^\]]+\]\s*/ig, ' ').trim();
    return stripped || null;
}

function mergeAttachmentIdentityIntoTitle(title, identity) {
    const cleanTitle = stripAttachmentIdentityFromTitle(title);
    const cleanIdentity = String(identity || '').trim();
    if (!cleanIdentity) {
        return cleanTitle;
    }

    const idTag = `[kangaroo-attachment-id=${cleanIdentity}]`;
    return cleanTitle ? `${cleanTitle} ${idTag}` : idTag;
}

function getAttachmentDisplayLabel(href, fallbackLabel = '') {
    const normalizedHref = normalizeLinkHref(href);
    const basename = safeDecodeUri(path.basename(normalizedHref || ''));
    return basename || String(fallbackLabel || '').trim() || decodeLinkLabelFromHref(normalizedHref);
}

function parsePdfWidthFromTitle(title, fallback = null) {
    const match = String(title || '').match(/(?:^|\s)\[kangaroo-pdf-width=(\d+)\]\s*$/i);
    return match ? clampPdfPreviewWidth(Number(match[1])) : fallback;
}

function stripPdfWidthFromTitle(title) {
    const stripped = String(title || '').replace(/\s*\[kangaroo-pdf-width=\d+\]\s*/ig, ' ').trim();
    return stripped || null;
}

function mergePdfWidthIntoTitle(title, width) {
    const cleanTitle = stripPdfWidthFromTitle(title);
    const widthTag = `[kangaroo-pdf-width=${clampPdfPreviewWidth(width)}]`;
    return cleanTitle ? `${cleanTitle} ${widthTag}` : widthTag;
}

function collectPdfWidthMetadata(markdown) {
    const entries = [];
    const linkRegex = /\[((?:\\[\s\S]|[^\]\\])*)\]\((<[^>]+>|[^)\s]+)(?:\s+"((?:[^"\\]|\\.)*)")?\)/g;
    let match;

    while ((match = linkRegex.exec(String(markdown || ''))) !== null) {
        const rawHref = String(match[2] || '').replace(/^<|>$/g, '');
        const normalizedHref = normalizeLinkHref(rawHref);
        if (!isPdfPreviewableHref(normalizedHref)) {
            continue;
        }

        // Preserve PDF preview metadata for both relative and absolute links so
        // width settings survive link normalization.
        const rawTitle = String(match[3] || '');
        entries.push({
            href: normalizedHref.replace(/^\.?\//, ''),
            identity: parseAttachmentIdentityFromTitle(rawTitle),
            width: parsePdfWidthFromTitle(rawTitle, null)
        });
    }

    return entries;
}

function isPdfPreviewableHref(href) {
    const normalized = normalizeLinkHref(href);
    if (!normalized) {
        return false;
    }

    if (/^(https?:|mailto:|#)/i.test(normalized)) {
        return false;
    }

    const withoutQuery = normalized.split(/[?#]/, 1)[0].replace(/^<|>$/g, '').trim();
    if (!withoutQuery) {
        return false;
    }

    return /\.pdf$/i.test(withoutQuery);
}

function resolvePdfPreviewAbsolutePath(href, bundlePath = null) {
    const normalized = normalizeLinkHref(href);
    if (!normalized) {
        return null;
    }

    if (/^(https?:|mailto:|#)/i.test(normalized)) {
        return null;
    }

    let candidatePath = normalized;
    if (/^file:/i.test(candidatePath)) {
        try {
            candidatePath = fileURLToPath(new URL(candidatePath));
        } catch {
            return null;
        }
    } else {
        candidatePath = candidatePath.split(/[?#]/, 1)[0].replace(/^<|>$/g, '').trim();
        if (!candidatePath) {
            return null;
        }

        if (!path.isAbsolute(candidatePath)) {
            const basePath = bundlePath ? path.resolve(String(bundlePath)) : process.cwd();
            candidatePath = path.resolve(basePath, candidatePath.replace(/^\.?\//, ''));
        }
    }

    if (!/\.pdf$/i.test(candidatePath)) {
        return null;
    }

    try {
        return fs.existsSync(candidatePath) ? candidatePath : null;
    } catch {
        return null;
    }
}

function normalizePdfNodeHref(href) {
    const normalized = normalizeLinkHref(href);
    if (!normalized) {
        return '';
    }

    if (/^file:/i.test(normalized) || path.isAbsolute(normalized)) {
        return normalized;
    }

    // Keep stored PDF nodes stable across edits by rewriting bundle-relative
    // links into the same normalized form the renderer expects.
    return normalized.replace(/^\.?\//, '');
}

function normalizePdfPreviewDataSource(src) {
    const normalized = String(src || '').trim();
    if (!normalized) return '';

    if (/^(data:|https?:|file:)/i.test(normalized)) {
        return normalized;
    }

    if (path.isAbsolute(normalized)) {
        return pathToFileURL(normalized).href;
    }

    return normalized;
}

function decodeLinkLabelFromHref(href) {
    const normalized = normalizeLinkHref(href);
    if (!normalized) return '';
    return getPathTail(normalized);
}

function getFileTypeLabel(filePath) {
    const extension = path.extname(String(filePath || '')).toLowerCase();
    if (!extension) return wt('文件');

    if (['.pdf'].includes(extension)) return 'PDF';
    if (['.doc', '.docx', '.pages'].includes(extension)) return wt('文档');
    if (['.xls', '.xlsx', '.numbers'].includes(extension)) return wt('表格');
    if (['.ppt', '.pptx', '.key'].includes(extension)) return 'PPT';
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.heic', '.heif'].includes(extension)) return wt('图片');
    if (['.mp4', '.mov', '.m4v', '.webm', '.ogv', '.avi', '.mkv'].includes(extension)) return wt('视频');
    if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(extension)) return wt('压缩包');
    if (['.md', '.markdown', '.txt', '.rtf'].includes(extension)) return wt('文本');

    return extension.slice(1).toUpperCase();
}

function getFileCardSubtitle(displayMeta, href, label) {
    const parts = [];
    const badge = String(displayMeta?.badge || '').trim();
    if (badge) {
        parts.push(badge);
    }

    const absolutePath = String(displayMeta?.absolutePath || '').trim();
    if (absolutePath) {
        const tail = path.basename(absolutePath);
        if (tail && tail !== label) {
            parts.push(tail);
        }
    } else if (href) {
        parts.push(String(href).trim());
    }

    return parts.join(' · ');
}

function getFileCardDescription(displayMeta, href, title = '') {
    return stripAttachmentIdentityFromTitle(String(title || '').trim() || null)
        || String(displayMeta?.title || '').trim()
        || String(href || '').trim();
}

function getFileCardFooterText(displayMeta, href) {
    return String(displayMeta?.absolutePath || href || '').trim();
}

const VSCODE_ICONS_BASE_URL = 'https://api.iconify.design/vscode-icons:';
const vscodeFileIconCache = new Map();
const vscodeFolderIconName = 'default-folder';
const vscodeFileDefaultIconName = 'default-file';
const vscodeLocalIconMap = {
    'default-folder': 'default-folder.svg',
    'default-file': 'default_file.svg',
    'file-type-pdf': 'file-type-pdf2.svg',
    'file-type-word': 'file-type-word2.svg',
    'file-type-doc': 'file-type-word2.svg',
    'file-type-docx': 'file-type-word2.svg',
    'file-type-excel': 'file-type-excel2.svg',
    'file-type-xls': 'file-type-excel2.svg',
    'file-type-xlsx': 'file-type-excel2.svg',
    'file-type-powerpoint': 'file-type-powerpoint2.svg',
    'file-type-ppt': 'file-type-powerpoint2.svg',
    'file-type-pptx': 'file-type-powerpoint2.svg',
    'file-type-text': 'file-type-text.svg',
    'file-type-markdown': 'file-type-text.svg',
    'file-type-zip': 'file-type-zip.svg'
};

function parseCssColorToRgba(color) {
    const normalized = String(color || '').trim();
    if (!normalized) {
        return null;
    }

    if (/^#([0-9a-f]{3,8})$/i.test(normalized)) {
        const hex = normalized.slice(1);
        const expand = (value) => value.length === 1 ? value + value : value;
        if (hex.length === 3 || hex.length === 4) {
            const r = parseInt(expand(hex[0]), 16);
            const g = parseInt(expand(hex[1]), 16);
            const b = parseInt(expand(hex[2]), 16);
            const a = hex.length === 4 ? parseInt(expand(hex[3]), 16) / 255 : 1;
            return { r, g, b, a };
        }

        if (hex.length === 6 || hex.length === 8) {
            const r = parseInt(hex.slice(0, 2), 16);
            const g = parseInt(hex.slice(2, 4), 16);
            const b = parseInt(hex.slice(4, 6), 16);
            const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
            return { r, g, b, a };
        }
    }

    const rgbMatch = normalized.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+)\s*)?\)$/i);
    if (rgbMatch) {
        return {
            r: Math.max(0, Math.min(255, Number(rgbMatch[1]))),
            g: Math.max(0, Math.min(255, Number(rgbMatch[2]))),
            b: Math.max(0, Math.min(255, Number(rgbMatch[3]))),
            a: rgbMatch[4] == null ? 1 : Math.max(0, Math.min(1, Number(rgbMatch[4])))
        };
    }

    return null;
}

function rgbaToHex({ r, g, b }) {
    const toHex = (value) => Math.round(Math.max(0, Math.min(255, value))).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function mixCssColors(colorA, colorB, weight = 0.5) {
    const a = parseCssColorToRgba(colorA);
    const b = parseCssColorToRgba(colorB);
    if (!a && !b) {
        return '#999999';
    }
    if (!a) {
        return rgbaToHex(b);
    }
    if (!b) {
        return rgbaToHex(a);
    }

    const w = Math.max(0, Math.min(1, Number(weight)));
    return rgbaToHex({
        r: a.r * (1 - w) + b.r * w,
        g: a.g * (1 - w) + b.g * w,
        b: a.b * (1 - w) + b.b * w
    });
}

function getThemeAwareFolderIconPalette() {
    const fallback = {
        main: '#de9c2d',
        shadow: '#737373',
        paper: '#f5f5f5',
        highlight: '#fad460'
    };

    if (typeof document === 'undefined' || typeof window === 'undefined' || !window.getComputedStyle) {
        return fallback;
    }

    const styles = window.getComputedStyle(document.documentElement);
    const accentWarm = String(styles.getPropertyValue('--accent-warm') || '').trim() || fallback.main;
    const panelSoft = String(styles.getPropertyValue('--panel-soft') || '').trim() || '#f5f5f5';
    const surfaceSheen = String(styles.getPropertyValue('--surface-sheen') || '').trim() || '#ffffff';
    const textColor = String(styles.getPropertyValue('--text') || '').trim() || '#2d2d2d';

    return {
        main: mixCssColors(accentWarm, surfaceSheen, 0.05),
        shadow: mixCssColors(accentWarm, textColor, 0.52),
        paper: mixCssColors(panelSoft, surfaceSheen, 0.68),
        highlight: mixCssColors(accentWarm, surfaceSheen, 0.28)
    };
}

function buildFolderIconSvg(palette = getThemeAwareFolderIconPalette()) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg id="Layer_1" data-name="Layer 1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 122.88 116.05">
  <defs>
    <style>
      .cls-1{fill:${palette.main};}
      .cls-2{fill:${palette.shadow};}
      .cls-3{fill:${palette.paper};}
      .cls-4{fill:${palette.highlight};}
    </style>
  </defs>
  <title>folder-directory-files</title>
  <path class="cls-1" d="M2.48,41.58H7V31.72a2.48,2.48,0,0,1,2.49-2.48h4.4V23.32a2.49,2.49,0,0,1,2.49-2.48H56.61a2.48,2.48,0,0,1,2.48,2.48v5.92h54.3a2.48,2.48,0,0,1,2.48,2.48v9.86h4.53a2.45,2.45,0,0,1,1,.2,1.69,1.69,0,0,1,.91.68,2.46,2.46,0,0,1,.59,1.6,2.33,2.33,0,0,1-.06.53l-8.68,63.81c-.48,5.67-3,7.65-7.94,7.65H14.7c-5.45,0-7.41-2.47-8-7.73L0,44.32A2.53,2.53,0,0,1,.26,43a1.7,1.7,0,0,1,1.39-1.22,2.63,2.63,0,0,1,.57-.13h.26Z"/>
  <path class="cls-1" d="M9.06,31.33V41.81H113.3V31.33H59.49A2.5,2.5,0,0,1,57,28.84V22.93H16.26v5.91a2.49,2.49,0,0,1-2.48,2.49Z"/>
  <path class="cls-2" d="M23.3,41.84V16.43a3.55,3.55,0,0,1,3.56-3.56H48.73v29Z"/>
  <polygon class="cls-3" points="48.73 15.25 25.7 15.25 25.7 41.8 48.73 41.8 48.73 15.25 48.73 15.25"/>
  <path class="cls-2" d="M35.88,25.88H48.73v3.23H35.88c-2,0-1.93-3.23,0-3.23Zm0,9.61H48.73v3.23H35.86c-2,0-1.93-3.23,0-3.23Z"/>
  <path class="cls-2" d="M46.29,41.84V3.64A3.65,3.65,0,0,1,49.94,0H87a2,2,0,0,1,1.56.75l18,17.47a2,2,0,0,1,1.47,2V41.84Z"/>
  <path class="cls-3" d="M105.52,41.69V20.57H89.06a2.05,2.05,0,0,1-2-2.05v-16H48.78V41.69Z"/>
  <path class="cls-2" d="M59.17,13.33H75.6c2,0,2,3.3,0,3.3H59.17c-2,0-2-3.3,0-3.3Zm0,19.68H88.84c2,0,2,3.3,0,3.3H59.16c-2,0-2-3.27,0-3.31Zm0-9.84H79.07c2,0,2,3.3,0,3.3H59.16c-2,0-2-3.3,0-3.3Z"/>
  <path class="cls-4" d="M3.63,45.09l7.07,63.52c.17,1.64,1.24,3.27,3,3.27H107c1.82,0,2.82-1.73,3-3.34l9.08-63.45Z"/>
</svg>`;
}

function getThemeAwareMediaIconPalette(kind = 'video') {
    const fallback = {
        main: kind === 'audio' ? '#4b8ae8' : '#e75749',
        shadow: kind === 'audio' ? '#2f5fb5' : '#c0392b',
        paper: '#f5f7fb'
    };

    if (typeof document === 'undefined' || typeof window === 'undefined' || !window.getComputedStyle) {
        return fallback;
    }

    const styles = window.getComputedStyle(document.documentElement);
    const danger = String(styles.getPropertyValue('--danger') || '').trim() || '#e75749';
    const syntaxLink = String(styles.getPropertyValue('--syntax-link') || '').trim() || '#4b8ae8';
    const panelSoft = String(styles.getPropertyValue('--panel-soft') || '').trim() || '#f5f5f5';
    const surfaceSheen = String(styles.getPropertyValue('--surface-sheen') || '').trim() || '#ffffff';
    const textColor = String(styles.getPropertyValue('--text') || '').trim() || '#2d2d2d';
    const base = kind === 'audio' ? syntaxLink : danger;

    return {
        main: mixCssColors(base, surfaceSheen, 0.06),
        shadow: mixCssColors(base, textColor, 0.42),
        paper: mixCssColors(panelSoft, surfaceSheen, 0.68)
    };
}

function buildMediaIconSvg(kind = 'video', palette = getThemeAwareMediaIconPalette(kind)) {
    const title = escapeSvgText(kind === 'audio' ? 'file-type-audio' : 'file-type-video');
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="10em" height="10em" viewBox="0 0 32 32">
  <title>${title}</title>
  <path fill="${palette.main}" d="M4.5 2.375A2.56 2.56 0 0 1 5.861 2h20.366a2.545 2.545 0 0 1 2.423 1.951a3.4 3.4 0 0 1 .072.862v11.176h-1.573a2 2 0 0 0-.22.022a5 5 0 0 0-.581-.011c-.3.007-.61-.014-.914.014a2.3 2.3 0 0 0-.4-.02h-4.739c-.2 0-.392.008-.587-.01l.1-.065l-6.353-3.813v3.889c-2.213-.005-4.427 0-6.64 0a2 2 0 0 0-.251.021c-.212-.032-.427-.016-.642-.016c-.284.006-.57-.015-.853.015a2 2 0 0 0-.253-.022H3.275c.006-3.635 0-7.27 0-10.9a4.8 4.8 0 0 1 .071-1.131A2.54 2.54 0 0 1 4.5 2.375m.54 2.188a.64.64 0 0 0-.489.606v1.316a.64.64 0 0 0 .627.6h1.309a.64.64 0 0 0 .6-.608c.005-.426 0-.853 0-1.279a.64.64 0 0 0-.329-.575a.7.7 0 0 0-.358-.078H5.264a1 1 0 0 0-.224.018m20.341 0a.64.64 0 0 0-.474.607v1.306a.64.64 0 0 0 .6.608c.436.005.872 0 1.308 0a.64.64 0 0 0 .627-.606c.006-.438 0-.876 0-1.314a.64.64 0 0 0-.594-.621c-.348-.009-.7 0-1.045 0a2 2 0 0 0-.422.024ZM5.042 8.38a.64.64 0 0 0-.452.4a1.1 1.1 0 0 0-.041.386v1.135a.637.637 0 0 0 .6.6c.4.008.795 0 1.192 0a.8.8 0 0 0 .395-.065a.64.64 0 0 0 .36-.574V8.983a.64.64 0 0 0-.6-.624c-.338-.008-.677 0-1.016 0a2.4 2.4 0 0 0-.438.021m20.338 0a.64.64 0 0 0-.433.4a1.1 1.1 0 0 0-.041.387v1.131a.64.64 0 0 0 .608.607c.406.006.812 0 1.218 0a.74.74 0 0 0 .38-.078a.64.64 0 0 0 .335-.558V8.985a.637.637 0 0 0-.593-.622c-.349-.009-.7 0-1.047 0a2 2 0 0 0-.428.022ZM5.041 12.2a.64.64 0 0 0-.491.608c0 .438-.005.877 0 1.315a.64.64 0 0 0 .627.6h1.3a.64.64 0 0 0 .608-.607v-1.307a.64.64 0 0 0-.605-.626c-.348-.007-.7 0-1.045 0a2 2 0 0 0-.394.017m20.335.006a.64.64 0 0 0-.43.394a1.1 1.1 0 0 0-.041.386v1.131a.64.64 0 0 0 .607.608c.435.005.87 0 1.306 0a.64.64 0 0 0 .628-.605c.006-.438 0-.876 0-1.313a.637.637 0 0 0-.592-.622c-.349-.01-.7 0-1.046 0a2 2 0 0 0-.431.015Z"/>
  <path fill="${palette.paper}" d="M13.458 12.1q3.176 1.908 6.353 3.813l-.1.065q-3.127 1.872-6.251 3.748V15.99q-.003-1.941-.002-3.89"/>
  <path fill="${palette.shadow}" d="M3.275 15.988h1.541a2 2 0 0 1 .253.022a.65.65 0 0 0-.409.273a.9.9 0 0 0-.111.518v1.045a.686.686 0 0 0 .685.689h1.192a.68.68 0 0 0 .657-.569c.008-.447 0-.9 0-1.343a.63.63 0 0 0-.521-.613a2 2 0 0 1 .251-.021h6.64v3.736q3.127-1.871 6.251-3.748c.2.018.391.007.587.01h4.741a2.3 2.3 0 0 1 .4.02a.64.64 0 0 0-.475.385a1 1 0 0 0-.045.407v1.014a.677.677 0 0 0 .691.719h1.16a.684.684 0 0 0 .686-.658v-.984a1.07 1.07 0 0 0-.1-.589a.64.64 0 0 0-.42-.292a2 2 0 0 1 .22-.022h1.573c.011 1.721 0 3.443 0 5.165v6.293a2.57 2.57 0 0 1-.612 1.651a2.54 2.54 0 0 1-1.563.868a8 8 0 0 1-.981.033H6.724a9 9 0 0 1-1.368-.048a2.56 2.56 0 0 1-2-1.846a2.8 2.8 0 0 1-.09-.746V16.891c.007-.3-.002-.602.009-.903m1.795 3.843a.6.6 0 0 0-.386.234a.76.76 0 0 0-.134.464v1.162a.685.685 0 0 0 .686.658h1.283a.687.687 0 0 0 .568-.716v-1.191a.62.62 0 0 0-.2-.458a.7.7 0 0 0-.487-.17H5.264a1 1 0 0 0-.194.017m20.366 0a.62.62 0 0 0-.522.58v1.222a.676.676 0 0 0 .69.718c.428 0 .857.005 1.285 0a.7.7 0 0 0 .562-.684v-1.013a.9.9 0 0 0-.123-.568a.66.66 0 0 0-.532-.267h-.954a2.3 2.3 0 0 0-.406.011ZM5.071 23.648a.6.6 0 0 0-.4.249a.77.77 0 0 0-.124.448v1.132a.7.7 0 0 0 .6.688h1.376a.687.687 0 0 0 .567-.717v-1.189a.62.62 0 0 0-.2-.459a.7.7 0 0 0-.484-.17H5.265a1 1 0 0 0-.194.018m20.362 0a.62.62 0 0 0-.492.427a1 1 0 0 0-.029.33V25.6a.68.68 0 0 0 .656.567h1.193a.69.69 0 0 0 .686-.719v-1.164a.66.66 0 0 0-.286-.545a1.46 1.46 0 0 0-.787-.11c-.312.01-.629-.02-.94.018Z"/>
</svg>`;
}

function getVscodeIconUrl(iconName) {
    const normalized = String(iconName || '').trim() || vscodeFileDefaultIconName;
    if (normalized === 'file-type-video' || normalized === 'file-type-audio') {
        const kind = normalized === 'file-type-audio' ? 'audio' : 'video';
        const palette = getThemeAwareMediaIconPalette(kind);
        const cacheKey = `media::${kind}::${palette.main}::${palette.shadow}::${palette.paper}`;
        if (vscodeFileIconCache.has(cacheKey)) {
            return vscodeFileIconCache.get(cacheKey);
        }
        const mediaIconUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(buildMediaIconSvg(kind, palette))}`;
        vscodeFileIconCache.set(cacheKey, mediaIconUrl);
        return mediaIconUrl;
    }

    if (normalized === vscodeFolderIconName) {
        const palette = getThemeAwareFolderIconPalette();
        const cacheKey = `folder::${palette.main}::${palette.shadow}::${palette.paper}::${palette.highlight}`;
        if (vscodeFileIconCache.has(cacheKey)) {
            return vscodeFileIconCache.get(cacheKey);
        }
        const folderIconUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(buildFolderIconSvg(palette))}`;
        vscodeFileIconCache.set(cacheKey, folderIconUrl);
        return folderIconUrl;
    }

    if (vscodeFileIconCache.has(normalized)) {
        return vscodeFileIconCache.get(normalized);
    }

    const localIconFile = vscodeLocalIconMap[normalized] || vscodeLocalIconMap[vscodeFileDefaultIconName];
    const localIconPath = localIconFile ? path.join(__dirname, 'assets', 'doc_icon', localIconFile) : '';
    const url = localIconPath && fs.existsSync(localIconPath)
        ? pathToFileURL(localIconPath).href
        : `${VSCODE_ICONS_BASE_URL}${encodeURIComponent(normalized)}.svg`;
    vscodeFileIconCache.set(normalized, url);
    return url;
}

function getVscodeFileIconNameForPath(displayMeta = {}, href = '') {
    const kind = String(displayMeta?.kind || '').toLowerCase();
    if (kind === 'folder' || kind === 'attachment-folder') {
        return vscodeFolderIconName;
    }

    const absolutePath = String(displayMeta?.absolutePath || href || '').trim();
    const ext = path.extname(absolutePath).toLowerCase();
    if (!ext) {
        return vscodeFileDefaultIconName;
    }

    const iconByExtension = {
        '.pdf': 'file-type-pdf',
        '.png': 'file-type-image',
        '.jpg': 'file-type-image',
        '.jpeg': 'file-type-image',
        '.gif': 'file-type-image',
        '.webp': 'file-type-image',
        '.avif': 'file-type-image',
        '.svg': 'file-type-image',
        '.heic': 'file-type-image',
        '.heif': 'file-type-image',
        '.mp4': 'file-type-video',
        '.mov': 'file-type-video',
        '.m4v': 'file-type-video',
        '.webm': 'file-type-video',
        '.ogv': 'file-type-video',
        '.avi': 'file-type-video',
        '.mkv': 'file-type-video',
        '.mp3': 'file-type-audio',
        '.wav': 'file-type-audio',
        '.flac': 'file-type-audio',
        '.aac': 'file-type-audio',
        '.m4a': 'file-type-audio',
        '.txt': 'file-type-text',
        '.md': 'file-type-markdown',
        '.markdown': 'file-type-markdown',
        '.json': 'file-type-json',
        '.jsonc': 'file-type-json',
        '.html': 'file-type-html',
        '.htm': 'file-type-html',
        '.css': 'file-type-css',
        '.js': 'file-type-js',
        '.mjs': 'file-type-js',
        '.cjs': 'file-type-js',
        '.ts': 'file-type-typescript',
        '.tsx': 'file-type-typescript',
        '.jsx': 'file-type-jsx',
        '.yml': 'file-type-yaml',
        '.yaml': 'file-type-yaml',
        '.toml': 'file-type-toml',
        '.xml': 'file-type-xml',
        '.csv': 'file-type-csv',
        '.doc': 'file-type-doc',
        '.docx': 'file-type-docx',
        '.xls': 'file-type-xls',
        '.xlsx': 'file-type-xlsx',
        '.ppt': 'file-type-ppt',
        '.pptx': 'file-type-pptx',
        '.zip': 'file-type-zip',
        '.rar': 'file-type-zip',
        '.7z': 'file-type-zip',
        '.tar': 'file-type-zip',
        '.gz': 'file-type-zip'
    };

    return iconByExtension[ext] || vscodeFileDefaultIconName;
}

const attachmentTextIconGroupMap = new Map([
    ['file-type-css', 'code'],
    ['file-type-html', 'code'],
    ['file-type-js', 'code'],
    ['file-type-jsx', 'code'],
    ['file-type-typescript', 'code'],
    ['file-type-xml', 'code'],
    ['file-type-json', 'data'],
    ['file-type-yaml', 'data'],
    ['file-type-toml', 'data'],
    ['file-type-csv', 'data'],
    ['file-type-markdown', 'doc'],
    ['file-type-text', 'doc'],
    ['default-file', 'doc']
]);

const attachmentTextIconPaletteSets = {
    code: [
        {
            main: '#4F8AF8',
            mainShadow: '#2F67C7',
            fold: '#3E77E0',
            foldLight: '#DBE8FF',
            footer: '#2B56A0',
            footerLight: '#EEF4FF',
            text: '#18202A'
        },
        {
            main: '#3FA7D6',
            mainShadow: '#237BA2',
            fold: '#2F92C4',
            foldLight: '#D9F2FB',
            footer: '#206D91',
            footerLight: '#EAF7FC',
            text: '#18202A'
        },
        {
            main: '#6673E6',
            mainShadow: '#4353B5',
            fold: '#5662D7',
            foldLight: '#E2E5FF',
            footer: '#3543A6',
            footerLight: '#EEF0FF',
            text: '#18202A'
        }
    ],
    data: [
        {
            main: '#4FAF72',
            mainShadow: '#357D4F',
            fold: '#40945F',
            foldLight: '#DDF3E5',
            footer: '#2D6D45',
            footerLight: '#EEF8F1',
            text: '#18202A'
        },
        {
            main: '#46B7A8',
            mainShadow: '#2B887B',
            fold: '#379D90',
            foldLight: '#D8F3F0',
            footer: '#276C62',
            footerLight: '#EAF8F6',
            text: '#18202A'
        },
        {
            main: '#92B84C',
            mainShadow: '#6F8F2F',
            fold: '#7FA340',
            foldLight: '#EEF5D5',
            footer: '#5D7621',
            footerLight: '#F4FAE5',
            text: '#18202A'
        }
    ],
    doc: [
        {
            main: '#A3ABB7',
            mainShadow: '#798390',
            fold: '#8E98A5',
            foldLight: '#E9EEF3',
            footer: '#65707B',
            footerLight: '#F2F5F8',
            text: '#18202A'
        },
        {
            main: '#C79A63',
            mainShadow: '#9A713B',
            fold: '#B58950',
            foldLight: '#F5E4C9',
            footer: '#866134',
            footerLight: '#FBF2E4',
            text: '#18202A'
        },
        {
            main: '#B08E7A',
            mainShadow: '#846955',
            fold: '#9C7E6A',
            foldLight: '#F0E4D9',
            footer: '#725B49',
            footerLight: '#FAF2EA',
            text: '#18202A'
        }
    ]
};

const attachmentTextIconCache = new Map();

function escapeSvgText(text) {
    return String(text || '').replace(/[<>&"]/g, (char) => ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        '"': '&quot;'
    }[char] || char));
}

function hashStringToPaletteIndex(value, paletteSize) {
    let hash = 0;
    for (const char of String(value || 'default')) {
        hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
    }
    return Math.abs(hash) % Math.max(1, paletteSize);
}

function getAttachmentTextIconLabel(displayMeta = {}, href = '', iconName = '') {
    const normalizedIconName = String(iconName || '').trim() || getVscodeFileIconNameForPath(displayMeta, href);
    const iconLabelMap = {
        'file-type-css': 'CSS',
        'file-type-html': 'HTML',
        'file-type-js': 'JS',
        'file-type-jsx': 'JSX',
        'file-type-typescript': 'TS',
        'file-type-json': 'JSON',
        'file-type-markdown': 'MD',
        'file-type-text': 'TXT',
        'file-type-xml': 'XML',
        'file-type-yaml': 'YAML',
        'file-type-toml': 'TOML',
        'file-type-csv': 'CSV'
    };

    if (iconLabelMap[normalizedIconName]) {
        return iconLabelMap[normalizedIconName];
    }

    if (normalizedIconName === vscodeFileDefaultIconName) {
        const absolutePath = String(displayMeta?.absolutePath || href || '').trim();
        const ext = path.extname(absolutePath).replace(/^\./, '').trim();
        if (!ext) {
            return 'FILE';
        }
        return ext.replace(/[^a-z0-9]+/ig, '').toUpperCase().slice(0, 6) || 'FILE';
    }

    return '';
}

function getAttachmentTextIconPalette(iconName = '', label = '') {
    const normalizedIconName = String(iconName || '').trim() || vscodeFileDefaultIconName;
    const groupName = attachmentTextIconGroupMap.get(normalizedIconName) || 'doc';
    const palettes = attachmentTextIconPaletteSets[groupName] || attachmentTextIconPaletteSets.doc;
    if (!Array.isArray(palettes) || palettes.length === 0) {
        return attachmentTextIconPaletteSets.doc[0];
    }

    return palettes[hashStringToPaletteIndex(label || normalizedIconName, palettes.length)] || palettes[0];
}

function isAttachmentTextIconName(iconName = '') {
    const normalizedIconName = String(iconName || '').trim() || vscodeFileDefaultIconName;
    return attachmentTextIconGroupMap.has(normalizedIconName);
}

function buildAttachmentTextIconSvg(label, palette = attachmentTextIconPaletteSets.doc[0]) {
    const normalizedLabel = escapeSvgText(String(label || '').trim() || 'FILE');
    const fontSize = normalizedLabel.length >= 6
        ? 50
        : normalizedLabel.length >= 5
            ? 58
            : normalizedLabel.length >= 4
                ? 64
                : 72;
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" shape-rendering="geometricPrecision" text-rendering="geometricPrecision" image-rendering="optimizeQuality" fill-rule="evenodd" clip-rule="evenodd" viewBox="0 0 420.999 511.605">
  <path fill="${palette.main}" d="M95.705.014h199.094l126.2 136.534v317.555c0 31.541-25.96 57.502-57.501 57.502H95.705c-31.55 0-57.502-25.873-57.502-57.502V57.515C38.203 25.886 64.076.014 95.705.014z"/>
  <path fill="${palette.mainShadow}" d="M341.028 133.408h-.019l79.99 55.363v-52.067h-54.356c-9.458-.149-17.998-1.273-25.615-3.296z"/>
  <path fill="${palette.foldLight}" d="M294.8 0l126.199 136.533v.171h-54.356c-45.068-.717-69.33-23.396-71.843-61.382V0z"/>
  <path fill="${palette.footer}" fill-rule="nonzero" d="M0 431.901V253.403l.028-1.26c.668-16.446 14.333-29.706 30.937-29.706h7.237v50.59h342.974c12.863 0 23.373 10.509 23.373 23.37v135.504c0 12.83-10.543 23.374-23.373 23.374H23.373C10.541 455.275 0 444.75 0 431.901z"/>
  <path fill="${palette.footer}" fill-rule="nonzero" d="M143.45 240.364a8.497 8.497 0 110-16.993h163.175a8.496 8.496 0 110 16.993H143.45zm0-59.176a8.497 8.497 0 110-16.993h172.304a8.496 8.496 0 010 16.993H143.45z"/>
  <path fill="#fff" fill-rule="nonzero" d="M11.329 276.171v154.728c0 7.793 6.38 14.179 14.178 14.179H380.174c7.8 0 14.179-6.38 14.179-14.179V297.406c0-7.8-6.388-14.179-14.179-14.179H37.892c-12.618-.096-19.586-1.638-26.563-7.056z"/>
  <text x="203" y="392" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${fontSize}" font-weight="700" fill="${palette.text}">${normalizedLabel}</text>
</svg>`;
}

function getAttachmentIconInfo(displayMeta = {}, href = '', iconName = '') {
    const resolvedIconName = String(iconName || '').trim() || getVscodeFileIconNameForPath(displayMeta, href);
    if (!isAttachmentTextIconName(resolvedIconName)) {
        return {
            isTextual: false,
            iconName: resolvedIconName,
            iconUrl: getVscodeIconUrl(resolvedIconName),
            label: ''
        };
    }

    const label = getAttachmentTextIconLabel(displayMeta, href, resolvedIconName);
    const palette = getAttachmentTextIconPalette(resolvedIconName, label);
    const cacheKey = `${resolvedIconName}::${label}::${palette.main}::${palette.mainShadow}::${palette.fold}::${palette.foldLight}::${palette.footer}::${palette.footerLight}::${palette.text}`;
    if (!attachmentTextIconCache.has(cacheKey)) {
        attachmentTextIconCache.set(cacheKey, `data:image/svg+xml;charset=utf-8,${encodeURIComponent(buildAttachmentTextIconSvg(label, palette))}`);
    }

    return {
        isTextual: true,
        iconName: resolvedIconName,
        iconUrl: attachmentTextIconCache.get(cacheKey),
        label
    };
}

function formatCompactBytes(value) {
    const size = Number(value);
    if (!Number.isFinite(size) || size < 0) {
        return '';
    }

    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
    if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
    return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function getDirectorySizeInfo(targetPath) {
    const normalized = String(targetPath || '').trim();
    if (!normalized) {
        return null;
    }

    const signature = `${normalized}|${getFileStatSignature(normalized)}`;
    const cached = getDirectorySizeInfo.cache.get(signature);
    if (cached) {
        return cached;
    }

    if (!getDirectorySizeInfo.pending.has(signature)) {
        const pending = calculateDirectorySizeInfoAsync(normalized)
            .then((info) => {
                getDirectorySizeInfo.cache.set(signature, info);
                scheduleAttachmentSizeLabelRefresh();
                return info;
            })
            .catch(() => null)
            .finally(() => {
                getDirectorySizeInfo.pending.delete(signature);
            });
        getDirectorySizeInfo.pending.set(signature, pending);
    }

    return null;
}
getDirectorySizeInfo.cache = new Map();
getDirectorySizeInfo.pending = new Map();

async function calculateDirectorySizeInfoAsync(targetPath) {
    const normalized = String(targetPath || '').trim();
    if (!normalized) {
        return { bytes: 0, count: 0 };
    }

    let bytes = 0;
    let count = 0;
    const stack = [normalized];
    let yieldedEntryCount = 0;

    while (stack.length) {
        const current = stack.pop();
        let entries = [];
        try {
            entries = await fs.promises.readdir(current, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            if (entry.name.startsWith('.')) {
                continue;
            }

            const entryPath = path.join(current, entry.name);
            let stat = null;
            try {
                stat = await fs.promises.lstat(entryPath);
            } catch {
                continue;
            }

            if (stat.isSymbolicLink()) {
                continue;
            }

            if (stat.isDirectory()) {
                count += 1;
                stack.push(entryPath);
            } else {
                bytes += Number(stat.size || 0);
                count += 1;
            }

            yieldedEntryCount += 1;
            if (yieldedEntryCount % 80 === 0) {
                await yieldDirectorySizeScanToUi();
            }
        }
    }

    return { bytes, count };
}

function yieldDirectorySizeScanToUi() {
    // Animation frames can stop in a hidden window, leaving the scan pending.
    return new Promise((resolve) => setTimeout(resolve, 0));
}

let attachmentSizeLabelRefreshTimer = null;
function scheduleAttachmentSizeLabelRefresh() {
    if (attachmentSizeLabelRefreshTimer != null) {
        return;
    }

    attachmentSizeLabelRefreshTimer = window.setTimeout(() => {
        attachmentSizeLabelRefreshTimer = null;
        if (typeof window.editor?.refreshAttachmentNodeLabels === 'function') {
            window.editor.refreshAttachmentNodeLabels(true);
        }
    }, 0);
}

function getAttachmentCardMetaLabel(displayMeta, href, sizeLabel) {
    const extension = path.extname(String(displayMeta?.absolutePath || href || '')).toLowerCase();
    const types = {
        '.ppt': 'PPT 演示文稿', '.pptx': 'PPT 演示文稿',
        '.doc': 'Word 文档', '.docx': 'Word 文档',
        '.xls': 'Excel 表格', '.xlsx': 'Excel 表格', '.csv': 'CSV 表格',
        '.txt': '文本文档', '.md': 'Markdown 文档',
        '.zip': '压缩文件', '.rar': '压缩文件', '.7z': '压缩文件',
        '.epub': 'EPUB 电子书', '.mp3': 'MP3 音频', '.wav': 'WAV 音频'
    };
    const kind = displayMeta?.kind === 'attachment-folder' ? wt('文件夹')
        : types[extension] ? wt(types[extension]) : extension ? `${extension.slice(1).toUpperCase()} ${wt('文件')}` : displayMeta?.badge || wt('文件');
    const missing = displayMeta?.kind === 'attachment-missing' ? wt('缺失') : '';
    return [kind, missing || sizeLabel].filter(Boolean).join(' · ');
}

function getFileCardSizeLabel(displayMeta, href, absolutePath = '') {
    const targetPath = String(absolutePath || displayMeta?.absolutePath || href || '').trim();
    if (!targetPath) {
        return '';
    }

    try {
        const stat = fs.existsSync(targetPath) ? fs.statSync(targetPath) : null;
        if (!stat) {
            return '';
        }

        if (stat.isDirectory()) {
            const info = getDirectorySizeInfo(targetPath);
            if (!info) {
                return wt('正在计算…');
            }
            return formatCompactBytes(info.bytes || 0) || formatCompactBytes(stat.size || 0);
        }

        return formatCompactBytes(stat.size);
    } catch {
        return '';
    }
}

function isVideoAttachmentHref(href) {
    const normalizedHref = normalizeLinkHref(href).replace(/^\.?\//, '');
    if (!normalizedHref.startsWith('attachments/')) {
        return false;
    }

    return /\.(mp4|mov|m4v|webm|ogv|avi|mkv)$/i.test(normalizedHref);
}

function isPdfAttachmentHref(href) {
    const normalizedHref = normalizeLinkHref(href).replace(/^\.?\//, '');
    if (!normalizedHref.startsWith('attachments/')) {
        return false;
    }

    return /\.pdf$/i.test(normalizedHref);
}

function collectDocumentAnchors(editor) {
    const anchors = [];

    editor.state.doc.descendants((node, pos) => {
        const type = node.type?.name;
        const isAnchor = node.isTextblock || type === 'image' || type === 'kangarooAttachment' || type === 'kangarooVideo' || type === 'kangarooPdf';
        if (!isAnchor) {
            return true;
        }

        const resolved = editor.state.doc.resolve(Math.min(pos + 1, editor.state.doc.content.size));
        const kind = getAnchorKind(node, resolved);
        const normalizedText = type === 'image'
            ? normalizeComparableText((node.attrs?.alt || getPathTail(node.attrs?.src || '')).trim())
            : type === 'kangarooAttachment'
                ? normalizeComparableText((node.attrs?.label || getPathTail(node.attrs?.href || '')).trim())
                : type === 'kangarooVideo'
                    ? normalizeComparableText((node.attrs?.label || getPathTail(node.attrs?.href || '')).trim())
                : type === 'kangarooPdf'
                    ? normalizeComparableText((node.attrs?.label || getPathTail(node.attrs?.href || '')).trim())
                : normalizeComparableText(node.textContent || '');

        if (!normalizedText && !node.isTextblock) {
            return true;
        }

        anchors.push({
            pos,
            nodeSize: node.nodeSize,
            isTextblock: Boolean(node.isTextblock),
            stableId: String(node.attrs?.id || '').trim() || null,
            displayText: type === 'image'
                ? (node.attrs?.alt || getPathTail(node.attrs?.src || '')).trim()
                : type === 'kangarooAttachment'
                    ? String(node.attrs?.label || getPathTail(node.attrs?.href || '')).trim()
                    : type === 'kangarooVideo'
                        ? String(node.attrs?.label || getPathTail(node.attrs?.href || '')).trim()
                        : type === 'kangarooPdf'
                            ? String(node.attrs?.label || getPathTail(node.attrs?.href || '')).trim()
                            : String(node.textContent || '').trim(),
            normalizedText,
            kind,
            level: type === 'heading' ? Number(node.attrs?.level || 1) : null
        });

        return true;
    });

    return anchors;
}

function buildDocKindAnchors(editor, semanticAnchors) {
    const anchors = {
        heading: [],
        task: [],
        attachment: []
    };
    let headingIndex = 0;
    let taskIndex = 0;
    let attachmentIndex = 0;
    const seenAttachmentKeys = new Set();

    editor.state.doc.descendants((node, pos) => {
        const type = node.type?.name;

        if (type === 'heading') {
            anchors.heading.push({
                kind: 'heading',
                kindIndex: headingIndex,
                pos,
                nodeSize: node.nodeSize,
                isTextblock: true,
                stableId: String(node.attrs?.id || '').trim() || null,
                displayText: String(node.textContent || '').trim(),
                normalizedText: normalizeComparableText(node.textContent || ''),
                level: Number(node.attrs?.level || 1),
                lineNumber: semanticAnchors.headings[headingIndex]?.lineNumber || 1
            });
            headingIndex += 1;
            return true;
        }

        if (type === 'taskItem') {
            const taskAnchor = findTaskItemAnchor(node, pos, taskIndex, semanticAnchors.tasks[taskIndex]);
            if (taskAnchor) {
                taskAnchor.checked = Boolean(node.attrs?.checked);
                anchors.task.push(taskAnchor);
                taskIndex += 1;
            }
            return true;
        }

        if (type === 'kangarooAttachment' || type === 'kangarooVideo' || type === 'kangarooPdf') {
            const href = String(node.attrs?.href || '');
            anchors.attachment.push({
                kind: 'attachment',
                kindIndex: attachmentIndex,
                pos,
                nodeSize: node.nodeSize,
                isTextblock: false,
                stableId: String(node.attrs?.id || '').trim() || null,
                displayText: String(node.attrs?.label || path.basename(href)).trim(),
                normalizedText: normalizeComparableText(node.attrs?.label || path.basename(href)),
                lineNumber: semanticAnchors.attachments[attachmentIndex]?.lineNumber || 1,
                relativePath: normalizeLinkHref(href).replace(/^\.?\//, ''),
                href,
                nodeType: type,
                isLink: false
            });
            attachmentIndex += 1;
            return true;
        }

        if (node.isText && node.marks?.length) {
            for (const mark of node.marks) {
                const href = String(mark.attrs?.href || '');
                if (!/attachments\//i.test(href)) continue;

                const attachmentKey = `${pos}:${href}:${node.text || ''}`;
                if (seenAttachmentKeys.has(attachmentKey)) continue;
                seenAttachmentKeys.add(attachmentKey);

                anchors.attachment.push({
                    kind: 'attachment',
                    kindIndex: attachmentIndex,
                    pos,
                    nodeSize: node.nodeSize,
                    isTextblock: false,
                    stableId: String(node.attrs?.id || '').trim() || null,
                    displayText: String(node.text || path.basename(href)).trim(),
                    normalizedText: normalizeComparableText(node.text || path.basename(href)),
                    lineNumber: semanticAnchors.attachments[attachmentIndex]?.lineNumber || 1,
                    relativePath: normalizeLinkHref(href).replace(/^\.?\//, ''),
                    href,
                    nodeType: 'text',
                    isLink: true
                });
                attachmentIndex += 1;
            }
        }

        return true;
    });

    return anchors;
}

function findTaskItemAnchor(taskNode, taskPos, kindIndex, semanticAnchor) {
    const firstTextblock = findFirstTextblockInNode(taskNode, taskPos);

    if (!firstTextblock) {
        return null;
    }

    return {
        kind: 'task',
        kindIndex,
        stableId: String(taskNode.attrs?.id || '').trim() || null,
        taskItemPos: taskPos,
        pos: taskPos,
        nodeSize: taskNode.nodeSize,
        isTextblock: true,
        headingLevel: clampNumber(Number(taskNode.attrs?.headingLevel || 0), 0, 6),
        displayText: String(firstTextblock.node.textContent || '').trim(),
        normalizedText: normalizeComparableText(firstTextblock.node.textContent || ''),
        lineNumber: semanticAnchor?.lineNumber || 1
    };
}

function findFirstTextblockInNode(node, basePos) {
    let firstTextblock = null;

    node.descendants((child, childPos) => {
        if (!firstTextblock && child.isTextblock) {
            firstTextblock = {
                pos: basePos + 1 + childPos,
                node: child
            };
            return false;
        }

        return true;
    });

    return firstTextblock;
}

function buildTextSearchMatchesForNode(node, basePos, normalizedQuery, baseMatch) {
    const { fullText, segments } = collectNodeTextSegments(node, basePos);
    if (!fullText || !segments.length) {
        return [];
    }

    const normalizedText = fullText.toLowerCase();
    const results = [];
    let searchFrom = 0;

    while (searchFrom <= normalizedText.length) {
        const matchIndex = normalizedText.indexOf(normalizedQuery, searchFrom);
        if (matchIndex === -1) break;

        const matchEnd = matchIndex + normalizedQuery.length;
        const from = getDocPositionForCharOffset(segments, matchIndex, false);
        const to = getDocPositionForCharOffset(segments, matchEnd, true);

        if (typeof from === 'number' && typeof to === 'number' && to >= from) {
            results.push({
                ...baseMatch,
                text: String(fullText).trim() || '(空行)',
                snippet: buildSearchSnippet(fullText, matchIndex, matchEnd),
                from,
                to,
                pos: from
            });
        }

        searchFrom = Math.max(matchEnd, matchIndex + 1);
    }

    return results;
}

function collectNodeTextSegments(node, basePos) {
    const segments = [];
    let fullText = '';

    node.descendants((child, childPos) => {
        if (!child.isText) {
            return true;
        }

        const text = String(child.text || '');
        if (!text) {
            return true;
        }

        const from = basePos + 1 + childPos;
        segments.push({
            from,
            to: from + text.length,
            startOffset: fullText.length,
            endOffset: fullText.length + text.length,
            text
        });
        fullText += text;
        return true;
    });

    return { fullText, segments };
}

function getDocPositionForCharOffset(segments, offset, isEnd) {
    if (!segments.length) return null;

    const safeOffset = Math.max(offset, 0);
    for (const segment of segments) {
        const segmentLength = segment.endOffset - segment.startOffset;
        if (safeOffset < segment.endOffset || (isEnd && safeOffset === segment.endOffset)) {
            const relativeOffset = Math.min(Math.max(safeOffset - segment.startOffset, 0), segmentLength);
            return segment.from + relativeOffset;
        }
    }

    const lastSegment = segments[segments.length - 1];
    return isEnd ? lastSegment.to : lastSegment.from;
}

function buildSearchSnippet(text, start, end, radius = 26) {
    const content = String(text || '');
    if (!content) return '';

    const sliceStart = Math.max(start - radius, 0);
    const sliceEnd = Math.min(end + radius, content.length);
    const prefix = sliceStart > 0 ? '…' : '';
    const suffix = sliceEnd < content.length ? '…' : '';
    return `${prefix}${content.slice(sliceStart, sliceEnd).replace(/\s+/g, ' ').trim()}${suffix}`;
}

function clampNumber(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function clearBrowserSelection() {
    try {
        window.getSelection?.()?.removeAllRanges?.();
    } catch {
        // no-op
    }
}

function resetEditorSelectionToDocumentStart(editor) {
    const view = editor?.view;
    const state = editor?.state;
    if (!view || !state?.doc) return;

    try {
        const tr = state.tr.setSelection(Selection.atStart(state.doc));
        view.dispatch(tr);
    } catch {
        // no-op
    }
}

function getEventTargetElement(target) {
    if (!target) return null;
    return target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement || null;
}

function isPdfInlineRenameInputTarget(target) {
    return Boolean(getEventTargetElement(target)?.closest?.('.attachment-inline-rename-input'));
}

function isInlineRenameInputTarget(target) {
    return Boolean(getEventTargetElement(target)?.closest?.('.attachment-inline-rename-input'));
}

function isVideoPlayerTarget(target) {
    return Boolean(getEventTargetElement(target)?.closest?.('[data-kangaroo-video-player]'));
}

function toFileUrlFromAbsolutePath(absolutePath) {
    const normalizedPath = String(absolutePath || '').trim();
    if (!normalizedPath) {
        return '';
    }

    try {
        return pathToFileURL(normalizedPath).href;
    } catch {
        return '';
    }
}

function toPlayableMediaUrl(source) {
    const normalizedSource = String(source || '').trim();
    if (!normalizedSource) {
        return '';
    }

    if (/^(data:|https?:|file:)/i.test(normalizedSource)) {
        return normalizedSource;
    }

    if (path.isAbsolute(normalizedSource)) {
        return toFileUrlFromAbsolutePath(normalizedSource);
    }

    return toFileUrlFromAbsolutePath(path.resolve(normalizedSource));
}

function rectsOverlapWithTolerance(a, b, tolerance = 0) {
    if (!a || !b) return false;
    return !(
        a.right < b.left - tolerance
        || a.left > b.right + tolerance
        || a.bottom < b.top - tolerance
        || a.top > b.bottom + tolerance
    );
}

function rangeContainsOrTouchesNode(range, node) {
    if (!range || !node || typeof document === 'undefined') return false;

    try {
        const nodeRange = document.createRange();
        nodeRange.selectNode(node);

        return !(
            range.compareBoundaryPoints(Range.END_TO_START, nodeRange) < 0
            || range.compareBoundaryPoints(Range.START_TO_END, nodeRange) > 0
        );
    } catch {
        return false;
    }
}

function selectionEndpointInsideNode(selection, node) {
    if (!selection || !(node instanceof Node)) {
        return false;
    }

    const endpoints = [selection.anchorNode, selection.focusNode];
    return endpoints.some((endpoint) => endpoint instanceof Node && (endpoint === node || node.contains(endpoint)));
}

function intersectsEditorSelectionWithDomNode(view, element, from, to, tolerance = 0) {
    if (!view || !(element instanceof HTMLElement) || typeof from !== 'number' || typeof to !== 'number') {
        return false;
    }

    const range = getDomNodeDocumentRange(view, element);
    if (!range) {
        return false;
    }

    return !(to < range.from - tolerance || from > range.to + tolerance);
}

function getDomNodeDocumentRange(view, element) {
    if (!view || !(element instanceof HTMLElement)) {
        return null;
    }

    try {
        const textNodes = getTextNodesUnder(element);
        if (textNodes.length) {
            const firstTextNode = textNodes[0];
            const lastTextNode = textNodes[textNodes.length - 1];
            const from = view.posAtDOM(firstTextNode, 0);
            const to = view.posAtDOM(lastTextNode, String(lastTextNode.textContent || '').length);
            if (typeof from === 'number' && typeof to === 'number') {
                return {
                    from: Math.min(from, to),
                    to: Math.max(from, to)
                };
            }
        }

        const from = view.posAtDOM(element, 0);
        const to = view.posAtDOM(element, element.childNodes.length);
        if (typeof from === 'number' && typeof to === 'number') {
            return {
                from: Math.min(from, to),
                to: Math.max(from, to)
            };
        }
    } catch {
        return null;
    }

    return null;
}

function getTextNodesUnder(element) {
    if (!element) return [];

    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            return String(node.textContent || '').trim()
                ? NodeFilter.FILTER_ACCEPT
                : NodeFilter.FILTER_REJECT;
        }
    });

    const nodes = [];
    let current = walker.nextNode();
    while (current) {
        nodes.push(current);
        current = walker.nextNode();
    }

    return nodes;
}

function normalizeMarkdownLineForMatch(line) {
    let text = String(line || '').trim();
    if (!text) return '';

    text = text.replace(/^#{1,6}(?:\s+|$)/, '');
    text = text.replace(/^>\s?/, '');
    text = text.replace(/^(?:[-+*]|\d+\.)\s+\[[ xX]\]\s+/, '');
    text = text.replace(/^(?:[-+*]|\d+\.)\s+/, '');
    text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => (alt || getPathTail(src)).trim());
    text = text.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (_, label, href) => (label || getPathTail(href)).trim());
    text = text.replace(/<img\b[^>]*alt\s*=\s*["']?([^"'>]*)["']?[^>]*src\s*=\s*["']?([^"'>\s]*)["']?[^>]*>/gi, (_, alt, src) => (alt || getPathTail(src)).trim());
    text = text.replace(/<[^>]+>/g, ' ');

    return normalizeComparableText(text);
}

function normalizeTodoLine(line, checked = false) {
    const taskMatch = String(line || '').match(/^(\s*)[-+*]\s+\[([ xX])\]\s*(.*)$/);
    if (taskMatch) {
        return `${taskMatch[1]}${taskMatch[3] || ''}`;
    }

    const bulletMatch = String(line || '').match(/^(\s*)(?:[-+*]|\d+\.)\s+(.*)$/);
    if (bulletMatch) {
        return `${bulletMatch[1]}- [${checked ? 'x' : ' '}] ${bulletMatch[2] || ''}`;
    }

    const indentMatch = String(line || '').match(/^(\s*)(.*)$/);
    const indent = indentMatch ? indentMatch[1] : '';
    const content = indentMatch ? indentMatch[2] : String(line || '');

    if (!content.trim()) {
        return `${indent}- [${checked ? 'x' : ' '}] `;
    }

    return `${indent}- [${checked ? 'x' : ' '}] ${content.trimStart()}`;
}

function parseTaskHeadingText(text) {
    const rawText = stripTaskCompletionTimestamp(String(text || ''));
    const match = rawText.match(/^\s*(#{1,6})(?:\s+(.+?)\s*)?$/);
    if (!match) return null;

    return {
        level: clampNumber(match[1].length, 1, 6),
        text: String(match[2] || '').trim()
    };
}

function findTaskItemSelectionContext(state, taskItemName = 'taskItem') {
    const { selection } = state || {};
    const { $from } = selection || {};
    if (!$from) {
        return null;
    }

    for (let depth = $from.depth; depth >= 0; depth--) {
        const node = $from.node(depth);
        if (node?.type?.name !== taskItemName) {
            continue;
        }

        return {
            depth,
            node,
            pos: $from.before(depth)
        };
    }

    return null;
}

function findHeadingSelectionContext(state, headingName = 'heading') {
    const { selection } = state || {};
    const { $from } = selection || {};
    if (!$from) {
        return null;
    }

    for (let depth = $from.depth; depth >= 0; depth--) {
        const node = $from.node(depth);
        if (node?.type?.name !== headingName) {
            continue;
        }

        return {
            depth,
            node,
            pos: $from.before(depth)
        };
    }

    return null;
}

function convertHeadingSelectionToTodo(editor, headingContext) {
    if (!editor?.state?.schema || !headingContext?.node || typeof headingContext.pos !== 'number') {
        return false;
    }

    const { state } = editor;
    const headingType = state.schema.nodes.heading;
    const taskListType = state.schema.nodes.taskList;
    const taskItemType = state.schema.nodes.taskItem;
    const paragraphType = state.schema.nodes.paragraph;
    if (!headingType || !taskListType || !taskItemType || !paragraphType) {
        return false;
    }

    const headingLevel = clampNumber(Number(headingContext.node.attrs?.level || 0), 1, 6);
    const taskItemNode = taskItemType.create({
        checked: false,
        headingLevel
    }, [paragraphType.create({}, headingContext.node.content)]);
    const replacementNode = taskListType.create({}, [taskItemNode]);
    const replaceFrom = headingContext.pos;
    const replaceTo = headingContext.pos + headingContext.node.nodeSize;

    try {
        const tr = state.tr.replaceWith(replaceFrom, replaceTo, replacementNode);
        const selectionPos = Math.min(replaceFrom + 3, tr.doc.content.size);
        tr.setSelection(Selection.near(tr.doc.resolve(selectionPos), 1));
        editor.view.dispatch(tr.scrollIntoView());
        return true;
    } catch {
        return false;
    }
}

function convertTodoHeadingToHeadingSelection(editor, taskContext) {
    if (!editor?.state?.schema || !taskContext?.node || typeof taskContext.pos !== 'number') {
        return false;
    }

    const { state } = editor;
    const headingType = state.schema.nodes.heading;
    if (!headingType) {
        return false;
    }

    const headingLevel = clampNumber(Number(taskContext.node.attrs?.headingLevel || 0), 0, 6);
    if (headingLevel <= 0) {
        return false;
    }

    const firstTextblock = findFirstTextblockInNode(taskContext.node, taskContext.pos);
    if (!firstTextblock?.node) {
        return false;
    }

    let taskListDepth = null;
    const { $from } = state.selection;
    for (let depth = taskContext.depth - 1; depth >= 0; depth--) {
        if ($from.node(depth)?.type?.name === 'taskList') {
            taskListDepth = depth;
            break;
        }
    }

    if (!Number.isInteger(taskListDepth) || taskListDepth < 0) {
        return false;
    }

    const taskListNode = $from.node(taskListDepth);
    const taskListPos = $from.before(taskListDepth);
    const taskItemIndex = $from.index(taskListDepth);
    const taskListType = taskListNode.type;
    const replacementNodes = [];
    const headingNode = headingType.create({
        level: headingLevel
    }, firstTextblock.node.content);

    let headingPos = taskListPos;
    const beforeItems = [];
    const afterItems = [];
    taskListNode.forEach((child, _offset, index) => {
        if (index < taskItemIndex) {
            beforeItems.push(child);
        } else if (index > taskItemIndex) {
            afterItems.push(child);
        }
    });

    if (beforeItems.length) {
        const beforeList = taskListType.create(taskListNode.attrs, Fragment.fromArray(beforeItems));
        replacementNodes.push(beforeList);
        headingPos += beforeList.nodeSize;
    }

    replacementNodes.push(headingNode);

    if (afterItems.length) {
        const afterList = taskListType.create(taskListNode.attrs, Fragment.fromArray(afterItems));
        replacementNodes.push(afterList);
    }

    try {
        const tr = state.tr.replaceWith(
            taskListPos,
            taskListPos + taskListNode.nodeSize,
            Fragment.fromArray(replacementNodes)
        );
        const selectionPos = Math.min(headingPos + 1, tr.doc.content.size);
        tr.setSelection(Selection.near(tr.doc.resolve(selectionPos), 1));
        editor.view.dispatch(tr.scrollIntoView());
        return true;
    } catch {
        return false;
    }
}

function isTaskItemEffectivelyEmpty(node) {
    if (!node || node.type?.name !== 'taskItem') {
        return false;
    }

    let hasVisibleText = false;
    let hasNestedContent = false;

    node.forEach((child, index) => {
        if (index === 0 && child?.type?.name === 'paragraph') {
            if (String(child.textContent || '').trim()) {
                hasVisibleText = true;
            }
            return;
        }

        if (child?.isTextblock && String(child.textContent || '').trim()) {
            hasVisibleText = true;
            return;
        }

        hasNestedContent = true;
    });

    return !hasVisibleText && !hasNestedContent;
}

function parseAnyHeadingMarkdownLine(line) {
    const headingMatch = String(line || '').match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!headingMatch) return null;

    return {
        level: clampNumber((headingMatch[1] || '').length, 1, 6),
        text: String(headingMatch[2] || '').trim(),
        task: false
    };
}

function normalizeTodoLineFromText(line, text, checked = false) {
    const currentLine = String(line || '');
    const visibleText = String(text || '').replace(/\s+/g, ' ').trim();
    const isTaskLine = /^(\s*)[-+*]\s+\[([ xX])\]\s*(.*)$/.test(currentLine);

    if (isTaskLine) {
        return visibleText;
    }

    if (!visibleText) {
        return `- [${checked ? 'x' : ' '}] `;
    }

    return `- [${checked ? 'x' : ' '}] ${visibleText}`;
}

function createTodoLineFromText(text, checked = false) {
    const visibleText = String(text || '').replace(/\s+/g, ' ').trim();
    if (!visibleText) {
        return `- [${checked ? 'x' : ' '}] `;
    }
    return `- [${checked ? 'x' : ' '}] ${visibleText}`;
}

function stripTodoLineToParagraph(line, text) {
    const taskMatch = String(line || '').match(/^(\s*)[-+*]\s+\[([ xX])\]\s*(.*)$/);
    if (taskMatch) {
        return String(taskMatch[3] || '').trim();
    }

    return String(text || '').replace(/\s+/g, ' ').trim();
}

function isTodoMarkdownLine(line) {
    return /^(\s*)[-+*]\s+\[([ xX])\]\s*(.*)$/.test(String(line || ''));
}

function updateTodoHeadingMarkdownLine(line, headingLevel = 0) {
    const taskMatch = String(line || '').match(/^(\s*)([-+*]|\d+\.)\s+\[([ xX])\]\s*(.*)$/);
    if (!taskMatch) {
        return null;
    }

    const nextHeadingLevel = clampNumber(Number(headingLevel || 0), 0, 6);
    const rawText = String(taskMatch[4] || '');
    const parsedHeading = parseTaskHeadingText(rawText);
    const currentHeadingLevel = parsedHeading ? clampNumber(Number(parsedHeading.level || 0), 0, 6) : 0;
    const baseText = parsedHeading ? parsedHeading.text : rawText;
    if (!baseText && nextHeadingLevel > 0) {
        return `${taskMatch[1]}${taskMatch[2]} [${taskMatch[3]}] ${'#'.repeat(nextHeadingLevel)}`;
    }
    const shouldRemoveHeading = nextHeadingLevel <= 0 || currentHeadingLevel === nextHeadingLevel;
    const nextText = shouldRemoveHeading
        ? baseText
        : `${'#'.repeat(nextHeadingLevel)} ${baseText}`.trim();

    return `${taskMatch[1]}${taskMatch[2]} [${taskMatch[3]}] ${nextText}`.trimEnd();
}

function applyTaskHeadingLevelsToMarkdown(markdown, headingLevels = []) {
    const lines = String(markdown || '').split('\n');
    let taskIndex = 0;

    for (let index = 0; index < lines.length; index++) {
        const match = lines[index].match(/^(\s*)([-+*]|\d+\.)\s+\[([ xX])\]\s*(.*)$/);
        if (!match) continue;

        const headingLevel = clampNumber(Number(headingLevels[taskIndex] || 0), 0, 6);
        const rawTaskText = String(match[4] || '');
        let taskText = rawTaskText;
        const existingHeading = parseTaskHeadingText(taskText);
        if (headingLevel > 0) {
            if (existingHeading) {
                taskText = existingHeading.text;
            }
            if (taskText) {
                taskText = `${'#'.repeat(headingLevel)} ${taskText}`.trim();
            } else {
                taskText = '#'.repeat(headingLevel);
            }
        }

        lines[index] = `${match[1]}${match[2]} [${match[3]}] ${taskText}`;
        taskIndex += 1;
    }

    return lines.join('\n');
}

const TASK_COMPLETION_TIMESTAMP_REGEX = /\s*@\+(\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)\s*$/;

function stripTaskCompletionTimestamp(text, options = {}) {
    const { trimTrailing = true } = options;
    const stripped = String(text || '').replace(TASK_COMPLETION_TIMESTAMP_REGEX, '');
    return trimTrailing ? stripped.trimEnd() : stripped;
}

function stripTaskCompletionTimestampsFromMarkdown(markdown) {
    const lines = String(markdown || '').split('\n');
    const nextLines = lines.map((line) => {
        const match = String(line || '').match(/^(\s*)([-+*]|\d+\.)\s+\[([ xX])\]\s*(.*)$/);
        if (!match) {
            return line;
        }

        const visibleText = stripTaskCompletionTimestamp(String(match[4] || ''), { trimTrailing: false });
        return `${match[1]}${match[2]} [${match[3]}] ${visibleText}`;
    });

    let nextMarkdown = nextLines.join('\n');
    if (String(markdown || '').endsWith('\n') && !nextMarkdown.endsWith('\n')) {
        nextMarkdown += '\n';
    }
    return nextMarkdown;
}

function serializeClipboardSliceToMarkdown(editorInstance, slice, { stripTaskTimestamps = false } = {}) {
    if (!slice) {
        return '';
    }

    const markdownManager = editorInstance?.editor?.markdown || editorInstance?.editor?.storage?.manager || null;
    if (!markdownManager || typeof markdownManager.serialize !== 'function') {
        return '';
    }

    try {
        const sliceJson = typeof slice.toJSON === 'function' ? slice.toJSON() : null;
        const content = sliceJson?.content || slice?.content?.toJSON?.() || [];
        const sliceContainsMediaNode = (nodes = []) => {
            for (const node of nodes) {
                if (!node || typeof node !== 'object') continue;
                if (node.type === 'image' || node.type === 'kangarooAttachment' || node.type === 'kangarooVideo' || node.type === 'kangarooPdf') {
                    return true;
                }
                if (Array.isArray(node.content) && sliceContainsMediaNode(node.content)) {
                    return true;
                }
            }
            return false;
        };
        const serializeContent = (nodes) => markdownManager.serialize({
            type: 'doc',
            content: nodes
        });
        const trimBoundaryWhitespaceNodes = (nodes = []) => {
            if (!Array.isArray(nodes) || !nodes.length) {
                return nodes;
            }

            const nextNodes = nodes.map((node) => {
                if (!node || typeof node !== 'object') {
                    return node;
                }

                if (Array.isArray(node.content)) {
                    return {
                        ...node,
                        content: trimBoundaryWhitespaceNodes(node.content)
                    };
                }

                return node;
            });

            let start = 0;
            let end = nextNodes.length;
            while (start < end) {
                const node = nextNodes[start];
                if (node?.type === 'text' && !String(node.text || '').trim()) {
                    start += 1;
                    continue;
                }
                break;
            }
            while (end > start) {
                const node = nextNodes[end - 1];
                if (node?.type === 'text' && !String(node.text || '').trim()) {
                    end -= 1;
                    continue;
                }
                break;
            }

            return nextNodes.slice(start, end);
        };

        const normalizeClipboardMarkdown = (value) => normalizeMarkdown(value || '').replace(/[ \t]+$/g, '');
        const serializeWithFallback = (nodes) => {
            try {
                return normalizeClipboardMarkdown(serializeContent(nodes) || '');
            } catch {
                return '';
            }
        };

        if (sliceContainsMediaNode(content)) {
            const directSerialized = serializeContent(content) || '';
            const normalizedDirect = normalizeMarkdown(directSerialized || '');
            return stripTaskTimestamps
                ? stripTaskCompletionTimestampsFromMarkdown(normalizedDirect)
                : normalizedDirect;
        }

        const originalSerialized = serializeWithFallback(content);
        const cleanedContent = trimBoundaryWhitespaceNodes(content);
        const cleanedSerialized = cleanedContent !== content ? serializeWithFallback(cleanedContent) : '';
        const normalized = cleanedSerialized && (
            !originalSerialized
            || originalSerialized === cleanedSerialized
            || /\s$/.test(originalSerialized)
        )
            ? cleanedSerialized
            : originalSerialized;
        return stripTaskTimestamps
            ? stripTaskCompletionTimestampsFromMarkdown(normalized)
            : normalized;
    } catch {
        return '';
    }
}

function isImageMarkdownLine(line) {
    const text = String(line || '').trim();
    if (!text) return false;
    return /^!\[[^\]]*\]\([^)]+\)$/.test(text) || /^<img\b[^>]*>/i.test(text);
}

function isImageContainerNode(node) {
    if (!node) return false;
    if (node.type?.name === 'image') return true;
    if (!node.isTextblock && !node.content) return false;

    let hasImage = false;
    let hasOtherVisibleContent = false;

    node.forEach?.((child) => {
        if (child.type?.name === 'image') {
            hasImage = true;
            return;
        }

        if (child.isText && String(child.text || '').trim()) {
            hasOtherVisibleContent = true;
            return;
        }

        if (child.type?.name !== 'hardBreak') {
            hasOtherVisibleContent = true;
        }
    });

    return hasImage && !hasOtherVisibleContent;
}

function isEffectivelyEmptyTextblockNode(node) {
    if (!node?.isTextblock) {
        return false;
    }

    if (isImageContainerNode(node)) {
        return false;
    }

    return !String(node.textContent || '').trim();
}

function isParagraphBreakOnlyNode(node) {
    if (node?.type?.name !== 'paragraph') {
        return false;
    }

    if (!node.childCount) {
        return true;
    }

    let hasBreak = false;
    let hasVisibleContent = false;

    node.forEach((child) => {
        if (child.type?.name === 'hardBreak') {
            hasBreak = true;
            return;
        }

        if (child.isText && !String(child.text || '').trim()) {
            return;
        }

        hasVisibleContent = true;
    });

    return !hasVisibleContent && (hasBreak || !String(node.textContent || '').trim());
}

function getAdjacentProseMirrorTextblock(element, direction = 1) {
    if (!(element instanceof HTMLElement)) {
        return null;
    }

    let current = direction < 0 ? element.previousElementSibling : element.nextElementSibling;
    while (current instanceof HTMLElement) {
        if (current.parentElement?.classList?.contains('ProseMirror')) {
            return current;
        }
        current = direction < 0 ? current.previousElementSibling : current.nextElementSibling;
    }

    return null;
}

function isEffectivelyEmptyDomTextblock(element) {
    if (!(element instanceof HTMLElement)) {
        return false;
    }

    if (!element.parentElement?.classList?.contains('ProseMirror')) {
        return false;
    }

    if (element.querySelector?.('[data-resize-container][data-node="image"]')) {
        return false;
    }

    return !String(element.textContent || '').trim();
}

function findLastImageNodePos(node, startPos) {
    if (!node || typeof startPos !== 'number') {
        return null;
    }

    if (node.type?.name === 'image') {
        return startPos;
    }

    if (!node.content?.childCount) {
        return null;
    }

    let offset = node.content.size;
    for (let index = node.childCount - 1; index >= 0; index--) {
        const child = node.child(index);
        offset -= child.nodeSize;
        const childPos = startPos + 1 + offset;
        const match = findLastImageNodePos(child, childPos);
        if (typeof match === 'number') {
            return match;
        }
    }

    return null;
}

function normalizeComparableText(text) {
    return String(text || '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function collectLinkMarkRanges(doc, linkMarkType) {
    const ranges = [];

    doc.descendants((node, pos) => {
        if (!node?.isText || !node.text || !node.marks?.length) {
            return true;
        }

        const linkMark = node.marks.find((mark) => mark.type === linkMarkType);
        if (!linkMark) {
            return true;
        }

        const from = pos;
        const to = pos + node.nodeSize;
        const previous = ranges[ranges.length - 1];

        if (
            previous
            && previous.to === from
            && String(previous.attrs?.href || '') === String(linkMark.attrs?.href || '')
            && String(previous.attrs?.title || '') === String(linkMark.attrs?.title || '')
        ) {
            previous.to = to;
            previous.text += node.text;
            return true;
        }

        ranges.push({
            from,
            to,
            text: node.text,
            attrs: { ...(linkMark.attrs || {}) }
        });
        return true;
    });

    return ranges;
}

function isEscapedMarkdownCharacter(text, index) {
    let slashCount = 0;
    for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor--) {
        slashCount += 1;
    }
    return slashCount % 2 === 1;
}

function findEditableMarkdownLinksInText(value) {
    const text = String(value || '');
    const matches = [];

    for (let start = 0; start < text.length; start++) {
        if (text[start] !== '[' || isEscapedMarkdownCharacter(text, start)) continue;
        if (start > 0 && text[start - 1] === '!' && !isEscapedMarkdownCharacter(text, start - 1)) continue;

        let labelEnd = -1;
        for (let cursor = start + 1; cursor < text.length; cursor++) {
            if (text[cursor] === '\n') break;
            if (text[cursor] === ']' && !isEscapedMarkdownCharacter(text, cursor)) {
                labelEnd = cursor;
                break;
            }
        }
        if (labelEnd <= start + 1 || text[labelEnd + 1] !== '(') continue;

        let destinationEnd = -1;
        let depth = 1;
        let quote = '';
        let insideAngleDestination = false;
        for (let cursor = labelEnd + 2; cursor < text.length; cursor++) {
            const character = text[cursor];
            if (character === '\n') break;
            if (isEscapedMarkdownCharacter(text, cursor)) continue;

            if (quote) {
                if (character === quote) quote = '';
                continue;
            }
            if ((character === '"' || character === "'") && /\s/.test(text[cursor - 1] || '')) {
                quote = character;
                continue;
            }
            if (character === '<' && depth === 1) {
                insideAngleDestination = true;
                continue;
            }
            if (character === '>' && insideAngleDestination) {
                insideAngleDestination = false;
                continue;
            }
            if (insideAngleDestination) continue;
            if (character === '(') {
                depth += 1;
                continue;
            }
            if (character === ')') {
                depth -= 1;
                if (depth === 0) {
                    destinationEnd = cursor;
                    break;
                }
            }
        }

        if (destinationEnd < 0) continue;
        const rawLabel = text.slice(start + 1, labelEnd);
        const destination = parseMarkdownLinkDestination(text.slice(labelEnd + 2, destinationEnd));
        if (!rawLabel || !destination?.href) continue;

        const source = text.slice(start, destinationEnd + 1);
        matches.push({
            source,
            label: rawLabel.replace(/\\([\[\]\(\)\\])/g, '$1'),
            rawLabel,
            href: destination.href,
            title: destination.title || '',
            index: start
        });
        start = destinationEnd;
    }

    return matches;
}

function parseEditableMarkdownLinkSource(value) {
    const source = String(value || '');
    const matches = findEditableMarkdownLinksInText(source);
    if (matches.length !== 1 || matches[0].index !== 0 || matches[0].source.length !== source.length) {
        return null;
    }
    return matches[0];
}

function getEditableLinkRangeLabel(range) {
    const parsed = parseEditableMarkdownLinkSource(range?.text || '');
    return parsed?.label || String(range?.text || '');
}

function composeEditableMarkdownLinkSource(label, href, title = null) {
    const normalizedHref = String(href || '').trim();
    const serializedHref = serializeMarkdownHref(normalizedHref);
    const hrefSource = /\s/.test(serializedHref)
        ? `<${serializedHref.replace(/>/g, '%3E')}>`
        : serializedHref;
    const normalizedTitle = String(title || '').trim();
    return normalizedTitle
        ? `[${escapeMarkdownLinkLabel(label)}](${hrefSource} "${escapeMarkdownTitle(normalizedTitle)}")`
        : `[${escapeMarkdownLinkLabel(label)}](${hrefSource})`;
}

function restoreEditableMarkdownLinkSerialization(value) {
    const markdown = String(value || '');
    if (!markdown.includes(EDITABLE_MARKDOWN_LINK_SERIALIZE_START)) {
        return markdown;
    }

    let output = '';
    let cursor = 0;
    while (cursor < markdown.length) {
        const start = markdown.indexOf(EDITABLE_MARKDOWN_LINK_SERIALIZE_START, cursor);
        if (start < 0) {
            output += markdown.slice(cursor);
            break;
        }

        output += markdown.slice(cursor, start);
        const contentStart = start + EDITABLE_MARKDOWN_LINK_SERIALIZE_START.length;
        const end = markdown.indexOf(EDITABLE_MARKDOWN_LINK_SERIALIZE_END, contentStart);
        if (end < 0) {
            output += markdown.slice(start);
            break;
        }

        const restoredSource = markdown.slice(contentStart, end)
            .replace(/\\([\\`*_\[\]~])/g, '$1')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&');
        output += restoredSource;
        cursor = end + EDITABLE_MARKDOWN_LINK_SERIALIZE_END.length;
    }

    return output;
}

function parseMarkdownLinkDestination(rawDestination) {
    const trimmed = String(rawDestination || '').trim();
    if (!trimmed) return null;

    const angleMatch = trimmed.match(/^<([^>]+)>(?:\s+"([^"]*)")?$/);
    if (angleMatch) {
        return {
            href: angleMatch[1].trim(),
            title: angleMatch[2] ? angleMatch[2].trim() : ''
        };
    }

    const titleMatch = trimmed.match(/^(\S+)\s+"([^"]*)"$/);
    if (titleMatch) {
        return {
            href: titleMatch[1].trim(),
            title: titleMatch[2].trim()
        };
    }

    return {
        href: trimmed,
        title: ''
    };
}

function getAnchorKind(node, resolvedPos) {
    const type = node.type?.name;
    if (type === 'heading') {
        return 'heading';
    }

    if (type === 'image') {
        return 'image';
    }

    if (type === 'kangarooAttachment' || type === 'kangarooVideo' || type === 'kangarooPdf') {
        return 'attachment';
    }

    if (resolvedPos) {
        for (let depth = resolvedPos.depth; depth >= 0; depth--) {
            if (resolvedPos.node(depth)?.type?.name === 'taskItem') {
                return 'task';
            }
        }
    }

    if (node.isTextblock && looksLikeAttachmentAnchor(node)) {
        return 'attachment';
    }

    return 'text';
}

function looksLikeAttachmentAnchor(node) {
    if (node?.type?.name === 'kangarooAttachment' || node?.type?.name === 'kangarooVideo' || node?.type?.name === 'kangarooPdf') {
        return true;
    }

    const text = String(node.textContent || '');
    if (/attachments\//i.test(text)) {
        return true;
    }

    let hasAttachmentMark = false;
    node.descendants((child) => {
        if (!child.isText || !child.marks?.length) {
            return true;
        }

        hasAttachmentMark = child.marks.some((mark) => {
            const href = mark.attrs?.href || '';
            return /attachments\//i.test(String(href));
        });

        return !hasAttachmentMark;
    });

    return hasAttachmentMark;
}

function buildMarkdownSemanticAnchors(markdown) {
    const lines = String(markdown || '').split('\n');
    const headings = [];
    const tasks = [];
    const attachments = [];

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const lineNumber = index + 1;

        const headingMatch = parseAnyHeadingMarkdownLine(line);
        if (headingMatch) {
            headings.push({
                lineNumber,
                level: headingMatch.level,
                text: normalizeComparableText(headingMatch.text)
            });
        }

        if (/^(?:[-+*]|\d+\.)\s+\[[ xX]\]\s+/.test(line)) {
            tasks.push({
                lineNumber,
                text: normalizeMarkdownLineForMatch(line)
            });
        }
    }

    const attachmentRegex = /\[((?:\\[\s\S]|[^\]\\])*)\]\((?:\.?\/)?attachments\/(<[^>]+>|[^)\s]+)(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))?\)/g;
    let match;
    while ((match = attachmentRegex.exec(markdown)) !== null) {
        const rawRelativePath = String(match[2] || '').replace(/^<|>$/g, '');
        attachments.push({
            lineNumber: getLineNumberAtOffset(markdown, match.index),
            text: normalizeComparableText(unescapeMarkdownLinkLabel(match[1] || '') || getPathTail(rawRelativePath))
        });
    }

    return { headings, tasks, attachments };
}

function findNextHeadingSemanticAnchor(headings, startIndex, level) {
    for (let index = startIndex; index < headings.length; index++) {
        if (Number(headings[index].level) === Number(level)) {
            return {
                anchor: headings[index],
                nextIndex: index + 1
            };
        }
    }

    if (headings[startIndex]) {
        return {
            anchor: headings[startIndex],
            nextIndex: startIndex + 1
        };
    }

    return null;
}

function isBlockLineMatch(lineText, blockText) {
    if (!lineText || !blockText) return false;
    if (lineText === blockText) return true;

    const shorterLength = Math.min(lineText.length, blockText.length);
    if (shorterLength >= 6 && (lineText.includes(blockText) || blockText.includes(lineText))) {
        return true;
    }

    const lineTokens = lineText.split(' ').filter(Boolean);
    const blockTokens = blockText.split(' ').filter(Boolean);
    if (!lineTokens.length || !blockTokens.length) return false;

    const overlap = blockTokens.filter((token) => lineTokens.includes(token)).length;
    const shorterTokenCount = Math.min(lineTokens.length, blockTokens.length);
    if (shorterTokenCount >= 2 && overlap >= shorterTokenCount) return true;
    if (shorterTokenCount >= 3 && overlap >= shorterTokenCount - 1) return true;

    return false;
}

function findClosestAnchorByLine(anchors, lineNumber) {
    if (!anchors.length) return null;

    return anchors.reduce((best, entry) => {
        if (!best) return entry;

        const nextDistance = Math.abs(entry.lineNumber - lineNumber);
        const bestDistance = Math.abs(best.lineNumber - lineNumber);
        if (nextDistance !== bestDistance) {
            return nextDistance < bestDistance ? entry : best;
        }

        return entry.lineNumber < best.lineNumber ? entry : best;
    }, null);
}

function getPathTail(value) {
    const normalized = String(value || '').split(/[?#]/)[0].replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    return parts[parts.length - 1] || normalized;
}

function getPositionAtOffset(text, offset) {
    const safeOffset = Math.max(0, Math.min(Number(offset) || 0, String(text || '').length));
    const before = String(text || '').slice(0, safeOffset);
    const lines = before.split('\n');
    return {
        lineNumber: lines.length,
        column: (lines[lines.length - 1] || '').length + 1
    };
}

function getLineNumberAtOffset(text, offset) {
    return getPositionAtOffset(text, offset).lineNumber;
}

module.exports = {
    KangarooAttachment,
    KangarooBlockMath,
    KangarooInlineMath,
    decodePreviewImageDataUrl,
    getPdfPreviewBitmapCacheKey,
    getPdfJsDocumentOptions,
    getPdfjsLib,
    renderPdfPreviewBitmap,
    normalizePdfJsData,
    resolvePdfJsWasmUrl,
    KangarooLink,
    KangarooWysiwygEditor,
    SimpleTiptapKangarooEditor,
    createWysiwygEditor,
    getAttachmentIconInfo,
    getVscodeFileIconNameForPath,
    getVscodeIconUrl,
    findEditableMarkdownLinksInText,
    parseEditableMarkdownLinkSource,
    composeEditableMarkdownLinkSource,
    restoreEditableMarkdownLinkSerialization,
    migrateLegacyLinkMarksToEditableMarkdownJson,
    buildMarkdownSemanticAnchors,
    insertPlainTextIntoEditor,
    tryConvertMathTextInput,
    toggleUnifiedCodeBlock
};
