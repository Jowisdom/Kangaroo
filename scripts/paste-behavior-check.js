const assert = require('assert');
const fs = require('fs');
const { fileURLToPath } = require('url');
const { Schema } = require('@tiptap/pm/model');
const { EditorState, TextSelection } = require('@tiptap/pm/state');
const { StarterKit } = require('@tiptap/starter-kit');
const { MarkdownManager } = require('@tiptap/markdown');
const {
  KangarooBlockMath,
  KangarooInlineMath,
  buildMarkdownSemanticAnchors,
  decodePreviewImageDataUrl,
  getPdfPreviewBitmapCacheKey,
  insertPlainTextIntoEditor,
  normalizePdfJsData,
  resolvePdfJsWasmUrl,
  tryConvertMathTextInput
} = require('../wysiwyg-editor');

const normalizedPdfBytes = normalizePdfJsData(Buffer.from([0x25, 0x50, 0x44, 0x46]));
assert.ok(normalizedPdfBytes instanceof Uint8Array);
assert.strictEqual(Buffer.isBuffer(normalizedPdfBytes), false);
assert.deepStrictEqual(Array.from(normalizedPdfBytes), [0x25, 0x50, 0x44, 0x46]);
assert.ok(getPdfPreviewBitmapCacheKey('file:///tmp/example.pdf', 560).startsWith('v:3|'));
const pdfJsWasmUrl = resolvePdfJsWasmUrl();
assert.ok(pdfJsWasmUrl.startsWith('file:'));
assert.ok(fs.existsSync(fileURLToPath(new URL('jbig2.wasm', pdfJsWasmUrl))));

let nativePreviewImageCount = 0;
global.window = {
  Image: class NativePreviewImage {
    constructor() {
      nativePreviewImageCount += 1;
    }

    set src(_value) {
      this.onload?.();
    }
  }
};
void decodePreviewImageDataUrl('data:image/png;base64,AA==');
assert.strictEqual(nativePreviewImageCount, 1);
delete global.window;

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'inline*', group: 'block' },
    text: { group: 'inline' }
  }
});

function createEditor(text = '') {
  const paragraph = schema.node('paragraph', null, text ? [schema.text(text)] : null);
  let state = EditorState.create({ schema, doc: schema.node('doc', null, [paragraph]) });
  const cursorPosition = text ? Math.ceil(text.length / 2) + 1 : 1;
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, cursorPosition)));

  return {
    editorInstance: {
      editor: {
        get state() {
          return state;
        },
        view: {
          dispatch(transaction) {
            state = state.apply(transaction);
          }
        }
      }
    },
    getState: () => state
  };
}

const multilineEditor = createEditor('beforeafter');
assert.strictEqual(
  insertPlainTextIntoEditor(multilineEditor.editorInstance, 'one\ntwo'),
  true
);
assert.strictEqual(multilineEditor.getState().doc.childCount, 2);
assert.strictEqual(multilineEditor.getState().doc.child(0).textContent, 'beforeone');
assert.strictEqual(multilineEditor.getState().doc.child(1).textContent, 'twoafter');

const literalHtmlEditor = createEditor();
assert.strictEqual(
  insertPlainTextIntoEditor(literalHtmlEditor.editorInstance, '<strong>plain</strong>'),
  true
);
assert.strictEqual(literalHtmlEditor.getState().doc.textContent, '<strong>plain</strong>');

const literalMarkdownEditor = createEditor();
assert.strictEqual(
  insertPlainTextIntoEditor(literalMarkdownEditor.editorInstance, '# 标题\n1. 列表项\n**粗体**'),
  true
);
assert.strictEqual(literalMarkdownEditor.getState().doc.childCount, 3);
assert.strictEqual(literalMarkdownEditor.getState().doc.child(0).type.name, 'paragraph');
assert.strictEqual(literalMarkdownEditor.getState().doc.child(0).textContent, '# 标题');
assert.strictEqual(literalMarkdownEditor.getState().doc.child(1).textContent, '1. 列表项');
assert.strictEqual(literalMarkdownEditor.getState().doc.child(2).textContent, '**粗体**');
assert.strictEqual(literalMarkdownEditor.editorInstance.suppressNextMarkdownImageConversion, true);

const literalImageMarkdownEditor = createEditor();
assert.strictEqual(
  insertPlainTextIntoEditor(literalImageMarkdownEditor.editorInstance, '![图片](https://example.com/a.png)'),
  true
);
assert.strictEqual(
  literalImageMarkdownEditor.getState().doc.textContent,
  '![图片](https://example.com/a.png)'
);

const literalLinkMarkdownEditor = createEditor();
assert.strictEqual(
  insertPlainTextIntoEditor(literalLinkMarkdownEditor.editorInstance, '[示例链接](https://example.com)'),
  true
);
assert.strictEqual(
  literalLinkMarkdownEditor.getState().doc.textContent,
  '[示例链接](https://example.com)'
);

const latexPaste = String.raw`在该模型中，每个神经元先由自身膜电位计算局部放电率：

\[
r_i=[u_i]_+^2.
\]

该放电率通过 Hill 函数激活局部状态 \(q_i\)：

\[
G(r_i)=\frac{r_i^m}{\theta^m+r_i^m},
\qquad
\tau_q\frac{dq_i}{dt}=-q_i+G(r_i).
\]

随后，\(q_i\) 产生与当前活动形状一致的局部再生电流：

\[
I_i^{\mathrm{pin}}=\kappa q_i[u_i]_+.
\]

因此，bump 中活动较强的神经元获得更强反馈，进而在离散神经元格点附近形成钉扎。若 \(\theta\) 过低，bump 内大量神经元都会使 \(G(r_i)\approx1\)，Hill 通道失去空间选择性，钉扎会变弱且调整变慢；应将 \(\theta\) 设在 bump 局部放电率的有效变化范围内。`;

const mathSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'inline*', group: 'block' },
    kangarooInlineMath: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: {
        latex: { default: '' },
        delimiter: { default: 'bracket' }
      }
    },
    kangarooBlockMath: {
      group: 'block',
      atom: true,
      attrs: {
        latex: { default: '' },
        delimiter: { default: 'bracket' }
      }
    },
    text: { group: 'inline' }
  }
});
let mathState = EditorState.create({
  schema: mathSchema,
  doc: mathSchema.node('doc', null, [mathSchema.node('paragraph')])
});
const mathEditorInstance = {
  editor: {
    get state() {
      return mathState;
    },
    view: {
      dispatch(transaction) {
        mathState = mathState.apply(transaction);
      }
    }
  }
};
assert.strictEqual(insertPlainTextIntoEditor(mathEditorInstance, latexPaste), true);
const pastedMathNodes = [];
mathState.doc.descendants((node) => {
  if (node.type.name === 'kangarooInlineMath' || node.type.name === 'kangarooBlockMath') {
    pastedMathNodes.push(node);
  }
  return true;
});
assert.strictEqual(pastedMathNodes.filter((node) => node.type.name === 'kangarooInlineMath').length, 5);
assert.strictEqual(pastedMathNodes.filter((node) => node.type.name === 'kangarooBlockMath').length, 3);
assert.strictEqual(pastedMathNodes[0].attrs.latex, 'r_i=[u_i]_+^2.');

let typingState = EditorState.create({
  schema: mathSchema,
  doc: mathSchema.node('doc', null, [
    mathSchema.node('paragraph', null, [mathSchema.text('$$x$')])
  ])
});
const typingView = {
  get state() {
    return typingState;
  },
  dispatch(transaction) {
    typingState = typingState.apply(transaction);
  }
};
assert.strictEqual(tryConvertMathTextInput(typingView, 5, 5, '$'), true);
assert.strictEqual(typingState.doc.child(0).type.name, 'kangarooBlockMath');
assert.strictEqual(typingState.doc.child(0).attrs.latex, 'x');

const markdownManager = new MarkdownManager({
  extensions: [StarterKit, KangarooInlineMath, KangarooBlockMath]
});
const parsedMathDocument = markdownManager.parse(latexPaste);
const parsedMathTypes = [];
const visitMathJson = (node) => {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'kangarooInlineMath' || node.type === 'kangarooBlockMath') {
    parsedMathTypes.push(node.type);
  }
  for (const child of node.content || []) visitMathJson(child);
};
visitMathJson(parsedMathDocument);
assert.deepStrictEqual(parsedMathTypes, [
  'kangarooBlockMath',
  'kangarooInlineMath',
  'kangarooBlockMath',
  'kangarooInlineMath',
  'kangarooBlockMath',
  'kangarooInlineMath',
  'kangarooInlineMath',
  'kangarooInlineMath'
]);
const serializedMathDocument = markdownManager.serialize(parsedMathDocument);
assert.ok(serializedMathDocument.includes(String.raw`\(q_i\)`));
assert.ok(serializedMathDocument.includes(String.raw`r_i=[u_i]_+^2.`));
assert.ok(!serializedMathDocument.includes(String.raw`r\_i=\[u\_i\]`));

const dollarMathDocument = markdownManager.parse('行内 $x_i$\n\n$$\ny_i^2\n$$');
const serializedDollarMath = markdownManager.serialize(dollarMathDocument);
assert.ok(serializedDollarMath.includes('$x_i$'));
assert.ok(serializedDollarMath.includes('$$\ny_i^2\n$$'));
const incompleteDollarMath = markdownManager.parse('$$x$');
assert.strictEqual(incompleteDollarMath.content[0].content[0].type, 'text');
assert.ok(!JSON.stringify(incompleteDollarMath).includes('kangarooInlineMath'));

const escapedLatexPaste = latexPaste
  .replace(/\\/g, '\\\\')
  .replace(/([\[\]_])/g, '\\$1')
  .split('\n')
  .join('\n\n');
const latexScanStartedAt = Date.now();
assert.deepStrictEqual(
  buildMarkdownSemanticAnchors(escapedLatexPaste),
  { headings: [], tasks: [], attachments: [] }
);
assert.ok(Date.now() - latexScanStartedAt < 250, 'LaTeX scanning should remain linear');

const escapedLabelAnchors = buildMarkdownSemanticAnchors(String.raw`[方括号\]标签](attachments/paper.pdf)`);
assert.strictEqual(escapedLabelAnchors.attachments.length, 1);
assert.strictEqual(escapedLabelAnchors.attachments[0].text, '方括号]标签');

console.log('Paste behavior check passed.');
