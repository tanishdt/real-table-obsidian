'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const moduleRef = { exports: {} };
const api = new Proxy({}, { get: () => class { constructor(el) { this.containerEl = el; } } });
const realm = { require: () => api, module: moduleRef, console, window: { clearTimeout() {}, setTimeout() {} } };
vm.runInNewContext(readFileSync(require.resolve('../main.js'), 'utf8'), realm);
const Plugin = moduleRef.exports;
const { parse, serialize } = Plugin.helpers;
const open = '~~~realtable';
const end = '~~~';
const baseline = 'widths: 180, 180\nheights: 0, 0\n| hello | world |\n| next | row |';
const changed = 'id: new-id\n' + baseline.replace('hello', 'edited');

function setup(initial, sourceMode = false) {
  let content = initial;
  const file = { path: 'Note.md' };
  const editor = {
    getValue: () => content,
    replaceRange(body, from, to) {
      assert.equal(from.ch, 0); assert.equal(to.ch, 0);
      const lines = content.split('\n');
      lines.splice(from.line, to.line - from.line, ...body.slice(0, -1).split('\n'));
      content = lines.join('\n');
    },
  };
  const view = { file, editor, getMode: () => 'source' };
  const plugin = new Plugin();
  plugin.app = {
    vault: { getAbstractFileByPath: () => file, async process(f, transform) { assert.equal(f, file); content = transform(content); } },
    workspace: { getLeavesOfType: () => sourceMode ? [{ view }] : [], getActiveViewOfType: () => null },
  };
  return { plugin, text: () => content, ctx: { sourcePath: file.path, getSectionInfo() { return null; } } };
}

for (const sourceMode of [false, true]) {
  test('writes an ID-less table with no section hint, keeping note surroundings (' + sourceMode + ')', async () => {
    const note = 'top\n' + open + '\n' + baseline + '\n' + end + '\nbottom\n';
    const { plugin, text, ctx } = setup(note, sourceMode);
    const el = { isConnected: false };
    assert.equal(await plugin.write(ctx, el, '', baseline, changed), true);
    assert.equal(text(), note.replace(baseline, changed));
    assert.equal(await plugin.write(ctx, el, '', baseline, changed), true);
  });
}
test('updates a named block inside a blockquoted list without changing framing or CRLF', async () => {
  const prev = 'id: stable\n' + baseline;
  const prefix = '>   ';
  const note = ['top', '> - ' + open, ...prev.split('\n').map(l => prefix + l), prefix + end, 'bottom'].join('\r\n');
  const { plugin, text, ctx } = setup(note);
  assert.equal(await plugin.write(ctx, {}, 'stable', prev, prev.replace('hello', 'edited')), true);
  assert.equal(text(), note.replace('hello', 'edited'));
});
test('never touches a table illustrated within a different fenced code block', async () => {
  const a = [open, baseline, end].join('\n');
  const note = ['~~~~markdown', a, '~~~~', a].join('\n');
  const { plugin, text, ctx } = setup(note);
  assert.equal(await plugin.write(ctx, {}, '', baseline, changed), true);
  assert.equal(text(), ['~~~~markdown', a, '~~~~', a.replace(baseline, changed)].join('\n'));
});
test('refuses ambiguous ID-less targets, duplicate IDs, externally edited or missing targets', async () => {
  const a = [open, baseline, end].join('\n');
  const prev = 'id: stable\n' + baseline;
  const named = a.replace(baseline, prev);
  for (const [note, originalId, expectedBody] of [[a + '\n' + a, '', baseline], [named + '\n' + named, 'stable', prev], [a.replace('hello', 'external edit'), '', baseline], ['nothing', '', baseline]]) {
    const { plugin, text, ctx } = setup(note);
    assert.equal(await plugin.write(ctx, {}, originalId, expectedBody, changed), false);
    assert.equal(text(), note);
  }
});
test('table fenced format preserves escaped pipes, line breaks and slashes', () => {
  const input = { id: 'safe', rows: [['top | bottom', 'two\nlines', "\\n"]], widths: [180, 180, 180], heights: [0] };
  assert.equal(JSON.stringify(parse(serialize(input), 180)), JSON.stringify({ id: input.id, widths: input.widths, heights: input.heights, rows: input.rows }));
});
test('registered widget assigns an ID and saves through the production flush path', async () => {
  const note = 'top\n' + open + '\n' + baseline + '\n' + end + '\nbottom';
  const { plugin, text, ctx } = setup(note, true);
  let widget;
  await Object.assign(plugin, {
    async loadData() { return {}; },
    registerMarkdownCodeBlockProcessor(lang, process) {
      assert.equal(lang, 'realtable');
      process(baseline, { isConnected: false, querySelector() { return null; } },
        { ...ctx, addChild(child) { widget = child; } });
    },
    registerEditorSuggest() {}, addSettingTab() {}, addCommand() {}, registerDomEvent() {},
  }).onload();
  widget.model.rows[0][0] = 'first edit';
  widget.dirty = true;
  assert.equal(await widget.flush(), true);
  assert.match(text(), /id: [a-z0-9]+/);
  assert.match(text(), /\| first edit \| world \|/);
  widget.model.rows[0][0] = 'second edit';
  widget.dirty = true;
  assert.equal(await widget.flush(), true);
  assert.match(text(), /\| second edit \| world \|/);
});

for (const variant of ['text editor', 'text preview', 'file editor', 'nested embed']) {
  test('saves a pasted block in a Canvas iframe: ' + variant, async () => {
    const body = 'id: pasted-id\n' + baseline;
    const original = ['heading', open, body, end, 'footnote'].join('\n');
    let native = original, editorText = original, saves = 0;
    const file = variant === 'file editor' ? 'Linked.md' : '';
    const editing = variant.endsWith('editor');
    const card = { contains: (el) => [shell, frame].includes(el), getAttribute: () => null };
    const shell = { closest: (sel) => sel.includes('embed') ? shell : card, getAttribute: () => null };
    const frame = { closest: (sel) => sel.includes('embed') ? shell : card };
    const embed = { ownerDocument: { defaultView: { frameElement: frame } }, getAttribute: (key) => key === 'src' ? 'Another.md' : null, parentElement: null };
    const el = { ownerDocument: { defaultView: { frameElement: frame } }, isConnected: true,
      closest(sel) { return variant === 'nested embed' && sel.includes('embed') ? embed : null; } };
    const editor = { getValue: () => editorText, replaceRange(text, from, to) {
      const lines = editorText.split('\n');
      lines.splice(from.line, to.line-from.line, ...text.slice(0,-1).split('\n'));
      editorText = lines.join('\n');
    } };
    const node = {
      nodeEl: card, contentEl: shell, isEditing: editing,
      getData: () => file ? { type: 'file', file } : { type: 'text', text: native },
      setText: (next) => { native = next; },
    };
    node.child = { node, containerEl: shell, editor: editing ? editor : null, getMode: () => editing ? 'source' : 'preview' };
    const canvas = { nodes: new Map([['card', node]]), requestSave() { saves++; } };
    const view = { canvas, contentEl: { contains: (el) => el === card }, file: { path: 'Demo.canvas' } };
    const plugin = new Plugin();
    plugin.app = { workspace: { getLeavesOfType: (t) => t === 'canvas' ? [{ view }] : [] },
      vault: { getAbstractFileByPath() { throw Error('Cannot bypass Canvas owner'); } } };
    assert.equal(await plugin.write({sourcePath:file}, el, 'pasted-id', body, body.replace('hello','edited')), variant !== 'nested embed');
    assert.equal(editing ? editorText : native, variant === 'nested embed' ? original : original.replace('hello','edited'));
    assert.equal(saves, variant === 'text preview' ? 1 : 0);
  });
}
