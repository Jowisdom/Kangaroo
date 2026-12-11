const assert = require('assert');
const { getSchema } = require('@tiptap/core');
const { MarkdownManager } = require('@tiptap/markdown');
const Document = require('@tiptap/extension-document').default;
const Paragraph = require('@tiptap/extension-paragraph').default;
const Text = require('@tiptap/extension-text').default;
const HardBreak = require('@tiptap/extension-hard-break').default;
const { EditorState, TextSelection } = require('@tiptap/pm/state');
const {
  KangarooAttachment,
  KangarooLink,
  KangarooWysiwygEditor,
  composeEditableMarkdownLinkSource,
  findEditableMarkdownLinksInText,
  migrateLegacyLinkMarksToEditableMarkdownJson,
  parseEditableMarkdownLinkSource,
  restoreEditableMarkdownLinkSerialization
} = require('../wysiwyg-editor');

const extensions = [
  Document,
  Paragraph,
  Text,
  HardBreak,
  KangarooAttachment,
  KangarooLink.configure({ autolink: false, linkOnPaste: false })
];
const schema = getSchema(extensions);
const linkType = schema.marks.link;

assert.strictEqual(linkType.spec.inclusive, false, 'Typing at the end of a link must leave the link mark');

const href = 'https://example.com';
const markdownSource = '[显示文字](https://example.com)';
const linkMark = linkType.create({ href, title: null });
const linkText = schema.text(markdownSource, [linkMark]);
const doc = schema.node('doc', null, [schema.node('paragraph', null, [linkText])]);
const linkEnd = markdownSource.length + 1;
let state = EditorState.create({ schema, doc });
state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, linkEnd)));
state = state.apply(state.tr.insertText('后'));

assert.strictEqual(state.doc.textContent, `${markdownSource}后`);
assert.strictEqual(state.doc.firstChild.lastChild.text, '后');
assert.strictEqual(
  state.doc.firstChild.lastChild.marks.some((mark) => mark.type === linkType),
  false,
  'Text inserted after a Markdown link must remain ordinary text'
);

assert.deepStrictEqual(parseEditableMarkdownLinkSource(markdownSource), {
  source: markdownSource,
  label: '显示文字',
  rawLabel: '显示文字',
  href,
  title: '',
  index: 0
});
assert.strictEqual(parseEditableMarkdownLinkSource(href), null);
assert.strictEqual(parseEditableMarkdownLinkSource(`<${href}>`), null);
assert.strictEqual(findEditableMarkdownLinksInText(`!${markdownSource}`).length, 0);
assert.strictEqual(composeEditableMarkdownLinkSource('显示文字', href), markdownSource);
assert.strictEqual(
  parseEditableMarkdownLinkSource('[查询](https://example.com/?a=1&b=2)').href,
  'https://example.com/?a=1&b=2'
);
assert.strictEqual(
  composeEditableMarkdownLinkSource('标题链接', href, '链接标题'),
  '[标题链接](https://example.com "链接标题")'
);
assert.strictEqual(
  parseEditableMarkdownLinkSource('[括号](https://example.com/a_(b))').href,
  'https://example.com/a_(b)'
);

function createConversionHarness(text, marks = [], cursor = text.length + 1) {
  const initialDoc = schema.node('doc', null, [
    schema.node('paragraph', null, text ? [schema.text(text, marks)] : null)
  ]);
  let editorState = EditorState.create({ schema, doc: initialDoc });
  editorState = editorState.apply(
    editorState.tr.setSelection(TextSelection.create(editorState.doc, cursor))
  );
  const editor = {
    get state() {
      return editorState;
    },
    view: {
      dispatch(transaction) {
        editorState = editorState.apply(transaction);
      }
    }
  };
  const instance = {
    editor,
    getCurrentTextblockContext() {
      return {
        node: editorState.doc.firstChild,
        from: 0,
        to: editorState.doc.firstChild.nodeSize
      };
    }
  };
  return {
    instance,
    getState: () => editorState,
    dispatch: (transaction) => editor.view.dispatch(transaction)
  };
}

const markdownHarness = createConversionHarness(markdownSource);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.convertMarkdownLinksInCurrentTextblock.call(markdownHarness.instance),
  true
);
assert.strictEqual(markdownHarness.getState().doc.textContent, markdownSource);
assert.strictEqual(markdownHarness.getState().doc.firstChild.firstChild.marks[0].attrs.href, href);

const editedUrlSource = '[显示文字](https://new.example/path)';
const editedUrlHarness = createConversionHarness(editedUrlSource, [linkMark]);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.convertMarkdownLinksInCurrentTextblock.call(editedUrlHarness.instance),
  true
);
assert.strictEqual(
  editedUrlHarness.getState().doc.firstChild.firstChild.marks[0].attrs.href,
  'https://new.example/path'
);

const invalidSource = '[显示文字](https://example.com';
const invalidHarness = createConversionHarness(invalidSource, [linkMark]);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.convertMarkdownLinksInCurrentTextblock.call(invalidHarness.instance),
  true
);
assert.strictEqual(invalidHarness.getState().doc.firstChild.firstChild.marks.length, 0);
invalidHarness.dispatch(
  invalidHarness.getState().tr.insertText(')', invalidHarness.getState().doc.firstChild.content.size + 1)
);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.convertMarkdownLinksInCurrentTextblock.call(invalidHarness.instance),
  true
);
assert.strictEqual(invalidHarness.getState().doc.textContent, markdownSource);
assert.strictEqual(invalidHarness.getState().doc.firstChild.firstChild.marks[0].attrs.href, href);

const rawUrlHarness = createConversionHarness(`${href} `);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.convertMarkdownLinksInCurrentTextblock.call(rawUrlHarness.instance),
  false
);
assert.strictEqual(rawUrlHarness.getState().doc.firstChild.firstChild.marks.length, 0);

const plainUrlHarness = createConversionHarness(href);
plainUrlHarness.dispatch(
  plainUrlHarness.getState().tr.setSelection(TextSelection.create(plainUrlHarness.getState().doc, 1, href.length + 1))
);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.canConvertSelectedTextToLink.call(plainUrlHarness.instance),
  true,
  'A selected text range should be eligible for link conversion'
);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.convertSelectedTextToLink.call(plainUrlHarness.instance),
  true,
  'A selected plain URL should convert into an editable Markdown link'
);
assert.strictEqual(plainUrlHarness.getState().doc.textContent, `[${href}](${href})`);
assert.strictEqual(plainUrlHarness.getState().doc.firstChild.firstChild.marks[0].attrs.href, href);

const ordinaryTextHarness = createConversionHarness('这是一段文字');
ordinaryTextHarness.dispatch(
  ordinaryTextHarness.getState().tr.setSelection(TextSelection.create(ordinaryTextHarness.getState().doc, 1, 7))
);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.canConvertSelectedTextToLink.call(ordinaryTextHarness.instance),
  true,
  'Ordinary selected text should be eligible for link conversion'
);
assert.strictEqual(
  KangarooWysiwygEditor.prototype.convertSelectedTextToLink.call(ordinaryTextHarness.instance),
  true,
  'Ordinary selected text should convert directly into a Markdown link'
);
assert.strictEqual(
  ordinaryTextHarness.getState().doc.textContent,
  composeEditableMarkdownLinkSource('这是一段文字', '这是一段文字')
);

const imageHarness = createConversionHarness('![图片](https://example.com/a.png)');
assert.strictEqual(
  KangarooWysiwygEditor.prototype.convertMarkdownLinksInCurrentTextblock.call(imageHarness.instance),
  false
);
assert.strictEqual(imageHarness.getState().doc.firstChild.firstChild.marks.length, 0);

const markdownManager = new MarkdownManager({ extensions });
const parsedExplicitLink = markdownManager.parse(`${markdownSource} 后`);
assert.strictEqual(parsedExplicitLink.content[0].content[0].text, markdownSource);
assert.strictEqual(parsedExplicitLink.content[0].content[0].marks[0].attrs.href, href);
const serializedExplicitLink = restoreEditableMarkdownLinkSerialization(
  markdownManager.serialize(parsedExplicitLink)
);
assert.strictEqual(serializedExplicitLink, `${markdownSource} 后`);
assert.strictEqual(serializedExplicitLink.includes('KANGAROO_EDITABLE_LINK'), false);
assert.strictEqual(serializedExplicitLink.includes('\\['), false);

const ampersandSource = '[查询](https://example.com/?a=1&b=2)';
const parsedAmpersandLink = markdownManager.parse(ampersandSource);
assert.strictEqual(
  restoreEditableMarkdownLinkSerialization(markdownManager.serialize(parsedAmpersandLink)),
  ampersandSource
);

const parsedRawUrl = markdownManager.parse(`${href} 后`);
assert.strictEqual(parsedRawUrl.content[0].content[0].text, `${href} 后`);
assert.strictEqual(parsedRawUrl.content[0].content[0].marks, undefined);

const parsedAngleUrl = markdownManager.parse(`<${href}> 后`);
assert.strictEqual(parsedAngleUrl.content[0].content[0].text, `<${href}> 后`);
assert.strictEqual(parsedAngleUrl.content[0].content[0].marks, undefined);

const migratedLegacyLabel = migrateLegacyLinkMarksToEditableMarkdownJson({
  type: 'doc',
  content: [{
    type: 'paragraph',
    content: [{ type: 'text', text: '旧链接', marks: [{ type: 'link', attrs: { href, title: null } }] }]
  }]
});
assert.strictEqual(migratedLegacyLabel.content[0].content[0].text, `[旧链接](${href})`);
assert.strictEqual(migratedLegacyLabel.content[0].content[0].marks[0].attrs.href, href);

const migratedLegacyRawUrl = migrateLegacyLinkMarksToEditableMarkdownJson({
  type: 'doc',
  content: [{
    type: 'paragraph',
    content: [{ type: 'text', text: href, marks: [{ type: 'link', attrs: { href, title: null } }] }]
  }]
});
assert.strictEqual(migratedLegacyRawUrl.content[0].content[0].text, href);
assert.strictEqual(migratedLegacyRawUrl.content[0].content[0].marks, undefined);

// Legacy attachment links can share a paragraph, including editable Markdown
// source and a title containing an obsolete absolute path. Use synthetic data.
// renderer.js supplies this global when the editor runs in Electron.
global.safeDecodeUri = value => {
  try { return decodeURIComponent(value); } catch { return value; }
};

function attachmentText(label, href, title = null) {
  return {
    type: 'text',
    text: composeEditableMarkdownLinkSource(label, href, title),
    marks: [{ type: 'link', attrs: { href, title } }]
  };
}

function normalizeAttachments(documentJson) {
  let editorState = EditorState.create({
    schema,
    doc: schema.nodeFromJSON(migrateLegacyLinkMarksToEditableMarkdownJson(documentJson))
  });
  const instance = {
    editor: {
      get state() { return editorState; },
      view: { dispatch: transaction => { editorState = editorState.apply(transaction); } }
    }
  };
  const normalize = () => KangarooWysiwygEditor.prototype.normalizeAttachmentNodes.call(instance);
  const changed = normalize();
  editorState.doc.check();
  assert.strictEqual(normalize(), false, 'Reopening normalized attachment cards must be idempotent');
  return { changed, doc: editorState.doc };
}

const archiveHref = 'attachments/申请材料.rar';
const folderHref = 'attachments/申请材料';
const legacyTitle = '/Volumes/OldDisk/笔记.kangaroo/attachments/申请材料.rar';
const archiveLink = attachmentText('申请材料.rar', archiveHref, legacyTitle);
const folderLink = attachmentText('申请材料', folderHref, '[kangaroo-attachment-id=1:123]');
const paragraphJson = content => ({ type: 'paragraph', content });

for (const separator of [[], [{ type: 'text', text: '  ' }], [{ type: 'hardBreak' }]]) {
  const result = normalizeAttachments({
    type: 'doc',
    content: [
      paragraphJson([attachmentText('说明.docx', 'attachments/说明.docx')]),
      paragraphJson([archiveLink, ...separator, folderLink]),
      paragraphJson([{ type: 'text', text: '后续正文' }])
    ]
  });
  assert.strictEqual(result.changed, true);
  const cards = [];
  result.doc.descendants(node => {
    if (node.type.name === 'kangarooAttachment') cards.push(node);
  });
  assert.deepStrictEqual(cards.map(node => node.attrs.href), ['attachments/说明.docx', archiveHref, folderHref]);
  assert.deepStrictEqual(cards.map(node => node.attrs.label), ['说明.docx', '申请材料.rar', '申请材料']);
  assert.strictEqual(cards[1].attrs.title, legacyTitle);
  assert.strictEqual(cards[2].attrs.identity, '1:123');
  assert.strictEqual(result.doc.lastChild.textContent, '后续正文');
  const separators = [];
  result.doc.descendants(node => {
    if (node.isText && node.text === '  ' || node.type.name === 'hardBreak') separators.push(node.type.name);
  });
  assert.deepStrictEqual(separators, separator.map(node => node.type), 'Separators must survive conversion');
  result.doc.forEach(node => {
    if (node.type.name === 'kangarooAttachment') assert.ok(node.isBlock);
  });

  const serialized = restoreEditableMarkdownLinkSerialization(markdownManager.serialize(result.doc.toJSON()));
  assert.ok(serialized.includes(legacyTitle), 'Attachment titles must survive serialization');
  const reopened = normalizeAttachments(markdownManager.parse(serialized));
  const reopenedHrefs = [];
  reopened.doc.descendants(node => {
    if (node.type.name === 'kangarooAttachment') reopenedHrefs.push(node.attrs.href);
  });
  assert.deepStrictEqual(reopenedHrefs, cards.map(node => node.attrs.href), 'Saving and reopening must retain all cards');
}

const mixedContent = normalizeAttachments({
  type: 'doc',
  content: [paragraphJson([
    { type: 'text', text: '参见 ' },
    archiveLink,
    { type: 'text', text: ' 和 ' },
    attachmentText('网站', href),
    { type: 'text', text: '。' }
  ])]
});
assert.strictEqual(mixedContent.doc.firstChild.child(0).text, '参见 ');
assert.strictEqual(mixedContent.doc.child(1).type.name, 'kangarooAttachment');
assert.strictEqual(mixedContent.doc.child(2).child(0).text, ' 和 ');
assert.strictEqual(mixedContent.doc.child(2).child(1).text, `[网站](${href})`);
assert.strictEqual(mixedContent.doc.child(2).child(1).marks[0].attrs.href, href);
assert.strictEqual(mixedContent.doc.child(2).lastChild.text, '。');

console.log('Link display check passed.');
