'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { rewriteMarkdown } = require('./textbundle-import');

// Never descend into bundles, trash, hidden directories or linked workspaces.
async function* documents(root, cancelled = () => false) {
    if (!root) return;
    const pending = [root];
    while (pending.length && !cancelled()) {
        const dir = pending.pop();
        let children;
        try { children = await fs.readdir(dir, { withFileTypes: true }); }
        catch { continue; } // Offline volume or inaccessible subdirectory.
        for (const child of children) {
            if (cancelled()) return;
            if (child.name.startsWith('.') || child.name === '回收站' || child.isSymbolicLink()) continue;
            const file = path.join(dir, child.name);
            if (child.isDirectory()) {
                if (/\.(kangaroo|textbundle)$/i.test(child.name)) yield file;
                else pending.push(file);
            } else if (child.isFile() && /\.(md|markdown|mdown|mkd)$/i.test(child.name)) yield file;
        }
    }
}

// ProseMirror positions are UTF-16 offsets. Adjacent text nodes can have
// different marks. Do not match through inline objects, cells or paragraphs.
function findRanges(doc, needle, matchCase = false) {
    const hits = [];
    if (!needle || /[\r\n]/.test(needle)) return hits;
    const literal = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(literal, matchCase ? 'gu' : 'giu');
    doc.descendants((block, pos) => {
        if (!block.isTextblock) return;
        let run = '', start = 0;
        const flush = () => {
            for (const match of run.matchAll(pattern)) {
                const from = start + match.index;
                hits.push({ from, to: from + match[0].length });
            }
            run = '';
        };
        block.forEach((node, offset) => {
            if (!node.isText) { flush(); return; }
            if (!run) start = pos + 1 + offset;
            run += node.text;
        });
        flush();
        return false;
    });
    return hits;
}

function inRoot(base, file) {
    const relative = path.relative(base, file);
    return relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function copyLocal(source, target, root, output) {
    const stat = await fs.lstat(source);
    if (stat.isSymbolicLink() || !inRoot(root, await fs.realpath(source)) || !inRoot(output, target)) {
        throw new Error(path.basename(source));
    }
    if (stat.isDirectory()) {
        await fs.mkdir(target);
        for (const child of await fs.readdir(source)) {
            await copyLocal(path.join(source, child), path.join(target, child), root, output);
        }
    } else if (stat.isFile()) {
        await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
    } else throw new Error(path.basename(source));
}

// Reserve a fresh export directory and only clean up that directory on failure.
async function exportMarkdown(destination, title, markdown, sourceRoot) {
    const parent = await fs.realpath(destination);
    const root = sourceRoot && await fs.realpath(sourceRoot);
    const assets = new Map();
    const content = rewriteMarkdown(markdown, href => {
        if (!href || /^(?:https?:|mailto:|data:|#|\/\/)/i.test(href)) return href;
        const [, name, suffix] = /^([^?#]*)(.*)$/.exec(href);
        if (!name) return href;
        if (!root || /^[a-z]+:/i.test(name)) throw new Error(name);
        const source = path.resolve(root, decodeURIComponent(name));
        if (!inRoot(root, source) || source === parent || inRoot(source, parent)) throw new Error(name);
        if (!assets.has(source)) assets.set(source, (assets.size + 1) + '-' + path.basename(source));
        return 'assets/' + encodeURIComponent(assets.get(source)) + suffix;
    });
    if (!title || title === '.' || title === '..' || path.basename(title) !== title) throw new Error(title);
    let folder;
    for (let index = 0; ; index++) {
        folder = path.join(parent, index ? title + '-' + index : title);
        try { await fs.mkdir(folder); break; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    try {
        if (assets.size) await fs.mkdir(path.join(folder, 'assets'));
        for (const [source, name] of assets) {
            await copyLocal(source, path.join(folder, 'assets', name), root, folder);
        }
        const output = path.join(folder, title + '.md');
        await fs.writeFile(output, content, { flag: 'wx' });
        return output;
    } catch (error) {
        await fs.rm(folder, { recursive: true, force: true });
        throw error;
    }
}
// Rich-text clipboard sources sometimes escape every Markdown block marker.
function markdownPasteSource(text) {
    let source = String(text || '').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
    if (!source.includes('\n') && !source.includes('![')) return null;
    const markers = source.match(/^ {0,3}(?:\\(?:#{1,6}[ \t]|>|[-+*][ \t]|\||\x60\\\x60\\\x60)|\d{1,9}\\\.[ \t])/gm);
    const escaped = markers?.length >= 2 && !/^ {0,3}(?:\x60{3}|~{3})/m.test(source);
    if (escaped) {
        let code = false;
        source = source.split('\n').map(line => {
            line = line.replace(/^(?:[ \t]*&#(?:x20|32);)+/i, s => s.replace(/&#(?:x20|32);/gi, ' '))
                .replace(/\\\x60/g, '\x60');
            if (/^\s*\x60{3}/.test(line)) { code = !code; return line; }
            return code ? line : line.replace(/^([ \t]*)\\([#>|+-])/, '$1$2')
                .replace(/\\([*~_#])/g, '$1').replace(/^([ \t]*\d{1,9})\\\./, '$1.');
        }).join('\n');
    }
    // Do not turn pasted HTML, local paths, or custom URI schemes into active content.
    if (/<[!/?a-z]/i.test(source) || /\]\(\s*(?!(?:https?:\/\/|mailto:|#))|^\s*\[[^\]]+\]:/im.test(source)) return null;
    if (!/!\[[^\]]*\]\(https?:\/\/[^)]+\)/i.test(source)
        && !/^ {0,3}(?:#{1,6}[ \t]|>[ \t]|[-+*][ \t]|\d{1,9}[.)][ \t]|\x60{3}|~{3}|\|[ \t]*:?-|:?-{3,}:?[ \t]*\|)/m.test(source)) return null;
    if (!/\n\n\n|[^\n]\n[^\n]/.test(source) && (escaped || /\n\n {0,3}\|?[ \t]*:?-{3,}:?[ \t]*\|/.test(source))) {
        source = source.replace(/\n\n/g, '\n');
    }
    return source;
}

module.exports = { markdownPasteSource, documents, findRanges, exportMarkdown };
