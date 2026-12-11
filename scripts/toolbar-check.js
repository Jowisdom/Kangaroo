const fs = require('fs');
const path = require('path');
const { Editor } = require('@tiptap/core');
const { StarterKit } = require('@tiptap/starter-kit');
const { toggleUnifiedCodeBlock } = require('../wysiwyg-editor');

function fail(message) {
  throw new Error(message);
}

const root = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const rendererSource = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
const editorSource = fs.readFileSync(path.join(root, 'wysiwyg-editor.js'), 'utf8');
const i18nSource = fs.readFileSync(path.join(root, 'i18n.js'), 'utf8');

if (!/data-tool="blockquote"/.test(indexHtml)) {
  fail('Expected the editor toolbar to include a block quote button');
}

if (!/data-tool="code-block"/.test(indexHtml)) {
  fail('Expected the editor toolbar to include a code block button');
}

if (!/data-tool="make-link"/.test(indexHtml)) {
  fail('Expected the editor toolbar to include a convert-to-link button');
}

if (!/tool === 'blockquote'/.test(rendererSource) || !/state\.blockquote/.test(rendererSource)) {
  fail('Expected renderer toolbar wiring and active state for block quotes');
}

if (!/tool === 'code-block'/.test(rendererSource) || !/state\.codeBlock/.test(rendererSource)) {
  fail('Expected renderer toolbar wiring and active state for code blocks');
}

if (!/tool === 'make-link'/.test(rendererSource) || !/convertSelectedTextToLink/.test(rendererSource)) {
  fail('Expected renderer toolbar wiring for converting selected text into links');
}

if ((editorSource.match(/toggleBlockquote\(\)/g) || []).length < 2) {
  fail('Expected both editor implementations to expose toggleBlockquote');
}

if ((editorSource.match(/isActive\('blockquote'\)/g) || []).length < 2) {
  fail('Expected both editor implementations to report block quote state');
}

if ((editorSource.match(/toggleCodeBlock\(\)/g) || []).length < 2) {
  fail('Expected both editor implementations to expose toggleCodeBlock');
}

if ((editorSource.match(/convertSelectedTextToLink\(\)/g) || []).length < 2) {
  fail('Expected both editor implementations to expose URL-to-link conversion');
}

if ((editorSource.match(/isActive\('codeBlock'\)/g) || []).length < 2) {
  fail('Expected both editor implementations to report code block state');
}

if (!i18nSource.includes("'添加引用块': 'Add block quote'") || !i18nSource.includes("'取消引用块': 'Remove block quote'")) {
  fail('Expected localized block quote toolbar labels');
}

if (!i18nSource.includes("'添加代码块': 'Add code block'") || !i18nSource.includes("'取消代码块': 'Remove code block'")) {
  fail('Expected localized code block toolbar labels');
}

const editor = new Editor({
  element: null,
  extensions: [StarterKit],
  content: {
    type: 'doc',
    content: ['第一段', '第二段', '第三段'].map(text => ({
      type: 'paragraph',
      content: [{ type: 'text', text }]
    }))
  }
});

editor.commands.setTextSelection({
  from: 1,
  to: editor.state.doc.content.size - 1
});
if (!toggleUnifiedCodeBlock(editor)) {
  fail('Expected a multi-paragraph selection to toggle into one code block');
}
if (editor.state.doc.childCount !== 1 || editor.state.doc.firstChild.type.name !== 'codeBlock') {
  fail('Expected selected paragraphs to merge into a single code block');
}
if (editor.state.doc.firstChild.textContent !== '第一段\n第二段\n第三段') {
  fail('Expected paragraph boundaries to become line breaks inside the code block');
}
if (!toggleUnifiedCodeBlock(editor)) {
  fail('Expected the unified code block to toggle back to paragraphs');
}
if (!Array.from({ length: editor.state.doc.childCount }, (_, index) => editor.state.doc.child(index).type.name).every(type => type === 'paragraph')) {
  fail('Expected every code-block line to return to a paragraph');
}
if (Array.from({ length: editor.state.doc.childCount }, (_, index) => editor.state.doc.child(index).textContent).join('|') !== '第一段|第二段|第三段') {
  fail('Expected code-block lines to remain intact after removing the code block');
}
editor.destroy();

console.log('Toolbar check passed.');
