const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const MarkdownIt = require('markdown-it');

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|tiff?|ico|heic|heif)$/i;
const METADATA = new Set(['text.md', 'text.markdown', 'info.json', 'document.json', 'manifest.json']);

async function hashFile(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

async function inspectSource(source) {
    const entries = [];
    async function visit(folder, prefix = '') {
        const names = (await fs.promises.readdir(folder)).sort();
        for (const name of names) {
            const relative = prefix ? `${prefix}/${name}` : name;
            const absolute = path.join(folder, name);
            const stat = await fs.promises.lstat(absolute);
            if (stat.isSymbolicLink()) throw new Error(`无法安全导入符号链接：${relative}`);
            if (stat.isDirectory()) {
                entries.push({ relative, directory: true });
                await visit(absolute, relative);
            } else if (stat.isFile()) {
                entries.push({ relative, hash: await hashFile(absolute) });
            } else {
                throw new Error(`无法导入特殊文件：${relative}`);
            }
        }
    }
    await visit(source);
    const digest = crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
    return { entries, digest };
}

function uniquePath(directory, name) {
    const parsed = path.parse(name);
    let result = name;
    for (let index = 1; fs.existsSync(path.join(directory, result)); index++) {
        result = `${parsed.name || name}-${String(index).padStart(2, '0')}${parsed.ext}`;
    }
    return result;
}

async function copyResources(source, target, snapshot) {
    const attachments = path.join(target, 'attachments');
    const images = path.join(attachments, 'images');
    await fs.promises.mkdir(images, { recursive: true });
    const mapping = new Map();
    const hashes = new Map(snapshot.entries.filter(entry => entry.hash).map(entry => [entry.relative, entry.hash]));

    async function copy(relative, parent) {
        const sourcePath = path.join(source, ...relative.split('/'));
        const stat = await fs.promises.lstat(sourcePath);
        if (stat.isSymbolicLink()) throw new Error(`无法安全导入符号链接：${relative}`);
        const destinationParent = stat.isFile() && IMAGE.test(relative) ? images : parent;
        const name = uniquePath(destinationParent, path.basename(relative));
        const targetPath = path.join(destinationParent, name);
        const targetRelative = path.relative(target, targetPath).split(path.sep).join('/');
        mapping.set(relative, targetRelative);
        let nestedImageRoot = '';
        async function copyTree(from, to, sourceRelative) {
            const entryStat = await fs.promises.lstat(from);
            if (entryStat.isSymbolicLink()) throw new Error(`无法安全导入符号链接：${sourceRelative}`);
            if (entryStat.isDirectory()) {
                await fs.promises.mkdir(to, { recursive: false });
                for (const child of (await fs.promises.readdir(from)).sort()) {
                    await copyTree(path.join(from, child), path.join(to, child), `${sourceRelative}/${child}`);
                }
            } else if (entryStat.isFile()) {
                await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
                if (await hashFile(to) !== hashes.get(sourceRelative)) throw new Error(`资源复制校验失败：${sourceRelative}`);
                if (stat.isDirectory() && IMAGE.test(sourceRelative)) {
                    if (!nestedImageRoot) {
                        nestedImageRoot = path.join(images, uniquePath(images, path.basename(relative)));
                        await fs.promises.mkdir(nestedImageRoot);
                    }
                    const nestedPath = sourceRelative.slice(relative.length + 1).split('/');
                    const imagePath = path.join(nestedImageRoot, ...nestedPath);
                    await fs.promises.mkdir(path.dirname(imagePath), { recursive: true });
                    await fs.promises.copyFile(from, imagePath, fs.constants.COPYFILE_EXCL);
                    if (await hashFile(imagePath) !== hashes.get(sourceRelative)) throw new Error(`图片复制校验失败：${sourceRelative}`);
                    mapping.set(sourceRelative, path.relative(target, imagePath).split(path.sep).join('/'));
                }
            } else throw new Error(`无法导入特殊文件：${sourceRelative}`);
        }
        await copyTree(sourcePath, targetPath, relative);
    }

    for (const name of (await fs.promises.readdir(source)).sort()) {
        if (METADATA.has(name)) continue;
        const absolute = path.join(source, name);
        const stat = await fs.promises.lstat(absolute);
        if (['assets', 'images', 'attachments'].includes(name) && stat.isDirectory()) {
            for (const child of (await fs.promises.readdir(absolute)).sort()) {
                if (name === 'attachments' && child === 'images' && (await fs.promises.lstat(path.join(absolute, child))).isDirectory()) {
                    for (const image of (await fs.promises.readdir(path.join(absolute, child))).sort()) await copy(`attachments/images/${image}`, attachments);
                } else {
                    await copy(`${name}/${child}`, attachments);
                }
            }
        } else await copy(name, attachments);
    }
    return mapping;
}

function createReferenceRewriter(mapping, sourcePath = '') {
    const sources = [...mapping.keys()].sort((a, b) => b.length - a.length);
    return href => {
        const raw = String(href || '');
        if (!raw || /^(?:(?!file:)[a-z][a-z\d+.-]*:|\/\/|#)/i.test(raw)) return raw;
        const match = raw.match(/^([^?#]*)([?#].*)?$/);
        let decoded;
        try {
            decoded = /^file:/i.test(match[1]) ? fileURLToPath(match[1]) : decodeURIComponent(match[1]);
            if (path.isAbsolute(decoded)) {
                if (!sourcePath) return raw;
                const relative = path.relative(sourcePath, decoded);
                if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return raw;
                decoded = relative;
            } else if (sourcePath && decoded.startsWith('../')) {
                const relative = path.relative(sourcePath, path.resolve(sourcePath, decoded));
                if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return raw;
                decoded = relative;
            }
            decoded = decoded.replace(/\\([ ()])/g, '$1').replace(/\\/g, '/').replace(/^\.\//, '');
        } catch { return raw; }
        const source = sources.find(candidate => decoded === candidate || decoded.startsWith(`${candidate}/`));
        if (!source) return raw;
        const target = mapping.get(source) + decoded.slice(source.length);
        return target.split('/').map(segment => encodeURIComponent(segment)).join('/') + (match[2] || '');
    };
}

function rewriteMarkdown(markdown, rewrite) {
    const transform = text => text
        .replace(/(!?\[(?:\\.|[^\]\\])*\]\(\s*)(<[^>\n]+>|(?:\\.|[^\s()\\]|\((?:\\.|[^()\\])*\))+)/g,
            (match, prefix, destination) => {
                const angled = destination.startsWith('<');
                const next = rewrite(angled ? destination.slice(1, -1) : destination);
                return prefix + (angled ? `<${next}>` : next);
            })
        .replace(/(<(?:img|a|video|audio|source)\b[^>]*?\b(?:src|href)\s*=\s*)(["'])(.*?)\2/gi,
            (match, prefix, quote, href) => `${prefix}${quote}${rewrite(href)}${quote}`);
    let fence = null;
    return String(markdown || '').split(/(?<=\n)/).map(line => {
        const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
        if (marker) {
            if (!fence) fence = marker[1];
            else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
            return line;
        }
        if (fence) return line;
        const definition = line.match(/^( {0,3}\[[^\]]+\]:\s*)(<[^>]+>|\S+)/);
        if (definition) {
            const destination = definition[2];
            const angled = destination.startsWith('<');
            const next = rewrite(angled ? destination.slice(1, -1) : destination);
            line = definition[1] + (angled ? `<${next}>` : next) + line.slice(definition[0].length);
        }
        return line.split(/(`+[^`]*`+)/g).map((part, index) => index % 2 ? part : transform(part)).join('');
    }).join('');
}

function rewriteDocumentJson(document, rewrite) {
    const copy = JSON.parse(JSON.stringify(document));
    const visit = node => {
        if (!node || typeof node !== 'object') return;
        // Kangaroo's editable links can store the literal Markdown source inside
        // the marked text as well as the href in the mark attributes.
        if (node.type === 'text' && typeof node.text === 'string' && node.marks?.some(mark => mark.type === 'link')) {
            node.text = rewriteMarkdown(node.text, rewrite);
        }
        if (node.attrs) {
            if (typeof node.attrs.href === 'string') node.attrs.href = rewrite(node.attrs.href);
            if (node.type === 'image' && typeof node.attrs.src === 'string') node.attrs.src = rewrite(node.attrs.src);
        }
        for (const mark of node.marks || []) visit(mark);
        for (const child of node.content || []) visit(child);
    };
    visit(copy);
    return copy;
}

function removeEmptyNestedParagraphs(document) {
    const visit = node => {
        if (!Array.isArray(node?.content)) return;
        if (node.type === 'paragraph' || node.type === 'heading') {
            // The Markdown parser represents some HTML comments as empty nested
            // paragraphs, which are invalid inside a text block and have no text.
            node.content = node.content.filter(child => child?.type !== 'paragraph' || (child.content && child.content.length));
        }
        for (const child of node.content) visit(child);
    };
    visit(document);
    return document;
}

function validateReferences(markdown, document, target, source = '') {
    const check = href => {
        let value = String(href || '').split(/[?#]/, 1)[0];
        try { value = /^file:/i.test(value) ? fileURLToPath(value) : decodeURIComponent(value).replace(/^\.\//, ''); } catch { return; }
        if (source && path.isAbsolute(value)) {
            const relative = path.relative(source, value);
            if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) throw new Error(`无法转换指向原 TextBundle 的资源：${relative}`);
        }
        if (!/^(assets|images|attachments)(?:\/|$)/.test(value)) return;
        const resolved = path.resolve(target, value);
        if (!resolved.startsWith(`${path.resolve(target)}${path.sep}`) || !fs.existsSync(resolved)) throw new Error(`找不到文档引用的资源：${value}`);
        if (!value.startsWith('attachments/')) throw new Error(`无法转换文档引用：${value}`);
    };
    const visitNode = node => {
        if (node?.attrs?.href) check(node.attrs.href);
        if (node?.type === 'image') check(node.attrs?.src);
        for (const mark of node?.marks || []) visitNode(mark);
        for (const child of node?.content || []) visitNode(child);
    };
    visitNode(document);
    const visitTokens = tokens => {
        for (const token of tokens) {
            if (token.type === 'link_open') check(token.attrGet('href'));
            if (token.type === 'image') check(token.attrGet('src'));
            if (token.children) visitTokens(token.children);
            if (token.type === 'html_inline' || token.type === 'html_block') {
                for (const match of token.content.matchAll(/\b(?:src|href)\s*=\s*(["'])(.*?)\1/gi)) check(match[2]);
            }
        }
    };
    visitTokens(new MarkdownIt({ html: true }).parse(markdown, {}));
}

module.exports = { inspectSource, copyResources, createReferenceRewriter, rewriteMarkdown, rewriteDocumentJson, removeEmptyNestedParagraphs, validateReferences };
