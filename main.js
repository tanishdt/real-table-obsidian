'use strict';
const { Plugin, PluginSettingTab, Setting, MarkdownView, MarkdownRenderer, MarkdownRenderChild, EditorSuggest, Menu, Notice } = require('obsidian');

let findCodeMirror;
try { findCodeMirror = require('@codemirror/view').EditorView?.findFromDOM; } catch {}
const LANG = 'realtable';
const MIN_W = 50;
const MIN_H = 28;
const SAVE_DELAY = 180;
const DEFAULTS = { columnWidth: 180 };

/* ---------- table text format ---------- */

const newId = () => Math.random().toString(36).slice(2, 9);
// Backslash escapes keep one row on one line, whatever the cell contains.
const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, '\\n');

function splitRow(line) {
  const cells = [];
  let cur = '';
  for (let i = 1; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      const next = line[++i];
      cur += next === 'n' ? '\n' : next === '|' || next === '\\' ? next : '\\' + next;
    } else if (ch === '|') {
      cells.push(cur.replace(/^ | $/g, ''));
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) cells.push(cur.trim());
  return cells;
}

function normalize(m, defaultWidth) {
  if (!m.rows.length) m.rows = [['', ''], ['', '']];
  const cols = Math.max(1, ...m.rows.map((r) => r.length));
  for (const r of m.rows) while (r.length < cols) r.push('');
  m.widths = Array.from({ length: cols }, (_, i) => m.widths[i] || defaultWidth);
  m.heights = Array.from({ length: m.rows.length }, (_, i) => m.heights[i] || 0);
  return m;
}

function parse(source, defaultWidth) {
  const m = { id: '', widths: [], heights: [], rows: [] };
  for (const raw of source.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('|')) m.rows.push(splitRow(line));
    else if (line.startsWith('id:')) m.id = line.slice(3).trim();
    else if (line.startsWith('widths:')) m.widths = line.slice(7).split(',').map(Number);
    else if (line.startsWith('heights:')) m.heights = line.slice(8).split(',').map(Number);
  }
  return normalize(m, defaultWidth);
}

function serialize(m) {
  return [
    `id: ${m.id}`,
    `widths: ${m.widths.join(', ')}`,
    `heights: ${m.heights.join(', ')}`,
    ...m.rows.map((r) => '| ' + r.map(esc).join(' | ') + ' |'),
  ].join('\n');
}

/* ---------- locating a block inside a note ---------- */

const OPEN = /^((?:[ \t]*>[ \t]?)*)([ \t]*)((?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?)(\x60{3,}|~{3,})(.*)$/;
const LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)(.*)$/;

function expandTabs(value) {
  let expanded = '';
  for (const ch of value) expanded += ch === '\t' ? ' '.repeat(4 - expanded.length % 4) : ch;
  return expanded;
}

function continuation(quote, lead, marker) {
  const prefix = quote + lead;
  return prefix + ' '.repeat(expandTabs(prefix + marker).length - expandTabs(prefix).length);
}

function findBlocks(lines) {
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(OPEN);
    if (!open) continue;
    const [, quote, lead, marker, fence, info] = open;
    const indent = continuation(quote, lead, marker);
    // For a fence opening on a list item, the marker indentation is required.
    // For a continuation fence, ordinary Markdown also tolerates up to three
    // spaces of local indentation; generated blocks always use the exact prefix.
    const q = expandTabs(quote);
    const boundary = !marker && expandTabs(quote + lead).length - q.length < 4 ? q : expandTabs(indent);
    for (let j = i + 1; j < lines.length; j++) {
      const line = expandTabs(lines[j]);
      if (line.trim() && !line.startsWith(boundary)) break;
      const t = line.slice(boundary.length).replace(/^ {0,3}/, '').trimEnd();
      if (t.startsWith(fence) && t === fence[0].repeat(t.length)) {
        if (info.trim() !== LANG) { i = j; break; }
        const body = lines.slice(i + 1, j);
        const id = body.map((l) => l.match(/^[ \t>]*id:\s*(\S+)/)).find(Boolean);
        blocks.push({ start: i, end: j, indent, id: id ? id[1] : '' });
        i = j;
        break;
      }
    }
  }
  return blocks;
}

function pickBlock(lines, id) {
  const same = findBlocks(lines).filter((b) => b.id === id);
  return same.length === 1 ? same[0] : undefined;
}

function bodyKey(source) {
  return source.replace(/\r\n/g, '\n').split('\n').map((line) => line.trim()).join('\n').trim();
}

function readBody(lines, block) {
  return bodyKey(lines.slice(block.start + 1, block.end)
    .map((line) => line.startsWith(block.indent)
      ? line.slice(block.indent.length)
      : line.replace(/^[ \t>]*(?=>)/, '').replace(/^>[ \t]?/, ''))
    .join('\n'));
}

// Only replace the exact block the widget originally rendered. Never guess
// between identical blocks, or overwrite a change made from another editor.
function locateForWrite(lines, originalId, baseline, replacement) {
  const matches = findBlocks(lines).filter((block) => block.id === originalId);
  const unchanged = matches.filter((block) => readBody(lines, block) === baseline);
  if (unchanged.length === 1 && (!originalId || matches.length === 1)) return unchanged[0];
  const id = replacement.match(/^id:\s*(\S+)/)?.[1];
  const saved = id && pickBlock(lines, id);
  return saved && readBody(lines, saved) === bodyKey(replacement) ? null : undefined;
}

/* ---------- Canvas card sources ---------- */

// Canvas text and file cards may render their editor and widgets in an
// Obsidian-owned iframe. Ordinary closest()/contains() stop at its document.
function frameHost(el) {
  try { return el?.ownerDocument?.defaultView?.frameElement || null; }
  catch { return null; }
}
function closestAcrossFrames(el, selector) {
  for (let n = el, depth = 0; n && depth < 8; n = frameHost(n), depth++) {
    const match = n.closest?.(selector);
    if (match) return match;
  }
  return null;
}
function encloses(outer, inner) {
  for (let n = inner, depth = 0; outer && n && depth < 8; n = frameHost(n), depth++) {
    if (outer === n || outer.contains?.(n)) return true;
  }
  return false;
}
const canvasCardOf = (el) => closestAcrossFrames(el, '.canvas-node') || closestAcrossFrames(el, '.canvas-node-container');
const editorScopeOf = (el) => canvasCardOf(el) || closestAcrossFrames(el, '.markdown-source-view');
function focusedWithin(doc, scope) {
  // A stale iframe can still report its old activeElement after a click elsewhere.
  let outer = doc;
  for (let frame = frameHost(doc?.documentElement), depth = 0; frame && depth < 8; frame = frameHost(frame), depth++) {
    const parent = frame.ownerDocument, active = parent?.activeElement;
    if (active && active !== parent.body && active !== frame &&
        !(scope && encloses(scope, active) && active.closest?.('.cm-content'))) return false;
    outer = parent;
  }
  return outer?.hasFocus?.() ?? true;
}
function topDocument(doc) {
  for (let frame = frameHost(doc?.documentElement), depth = 0; frame && depth < 8; frame = frameHost(frame), depth++) doc = frame.ownerDocument;
  return doc;
}
function outerRect(el, doc) {
  let { left, top, width, height } = el.getBoundingClientRect();
  let at = el;
  for (let frame = frameHost(at), depth = 0; frame && depth < 8 && at.ownerDocument !== doc; frame = frameHost(at), depth++) {
    const rect = frame.getBoundingClientRect();
    const sx = rect.width / (frame.offsetWidth || rect.width || 1);
    const sy = rect.height / (frame.offsetHeight || rect.height || 1);
    left = rect.left + sx * (frame.clientLeft + left);
    top = rect.top + sy * (frame.clientTop + top);
    width *= sx; height *= sy; at = frame;
  }
  return { left, top, width, height };
}
const EMBED = '.internal-embed,.markdown-embed';
const canvasLeaves = (app) => (app.workspace.getLeavesOfType('canvas') || []).filter((l) => l.view?.canvas);
function nodeData(node) {
  try { return node?.getData?.(); } catch { return null; }
}
function exactTable(raw, id, baseline) {
  if (typeof raw !== 'string' || raw.length > 8_000_000) return false;
  const lines = raw.split(/\r?\n/);
  const blocks = findBlocks(lines).filter((b) => b.id === id);
  return blocks.filter((b) => readBody(lines, b) === baseline).length === 1 && (!id || blocks.length === 1);
}
function resolveCanvas(app, el, path, id, baseline) {
  const card = canvasCardOf(el);
  if (!card) return null;
  const candidates = canvasLeaves(app).filter(({ view }) => [view.containerEl, view.contentEl, view.canvas.wrapperEl, view.canvas.canvasEl].some((root) => encloses(root, card)));
  if (candidates.length !== 1) return null;
  const { view } = candidates[0], canvas = view.canvas;
  if (!canvas.nodes?.values || canvas.readonly === true) return null;
  if (path && /\.canvas$/i.test(path) && view.file?.path && view.file.path !== path) return null;
  const nodes = [...new Set(canvas.nodes.values())];
  const roots = (n) => [n.nodeEl, n.containerEl, n.contentEl, n.wrapperEl, n.content?.containerEl];
  const local = nodes.filter((n) => roots(n).some((root) => root === card || (encloses(card, root) && encloses(root, el))));
  const cardId = card.getAttribute?.('data-node-id') || card.getAttribute?.('data-id');
  const byId = cardId ? nodes.filter((n) => String(n.id ?? nodeData(n)?.id) === cardId) : [];
  if (local.length > 1 || byId.length > 1 || (local[0] && byId[0] && local[0] !== byId[0])) return null;
  let node = local[0] || byId[0];
  const embed = closestAcrossFrames(el, EMBED);
  const embedded = encloses(card, embed);
  if (!node && !cardId && typeof canvas.nodeFromEl === 'function') {
    let direct;
    try { direct = canvas.nodeFromEl(el) || canvas.nodeFromEl(card); } catch {}
    if (nodes.includes(direct) && (exactTable(nodeData(direct)?.text ?? direct.text, id, baseline) || (nodeData(direct)?.type || direct.type) === 'file')) node = direct;
  }
  const embeddedParent = embedded && closestAcrossFrames(embed.parentElement || frameHost(embed), EMBED);
  const linkedEmbed = embedded && (embed.getAttribute?.('src') || embed.getAttribute?.('data-href') ||
    encloses(card, embeddedParent));

  if (!node && !cardId && !linkedEmbed && !/\.md$/i.test(path || '')) {
    const exact = nodes.filter((n) => {
      const d = nodeData(n);
      return (d?.type || n.type) === 'text' && !(d?.file || n.file) &&
        !roots(n).map(canvasCardOf).filter(Boolean).some((root) => root !== card) &&
        exactTable(d?.text ?? n.text, id, baseline);
    });
    if (exact.length === 1) node = exact[0];
  }
  if (!node) return null;
  const data = nodeData(node);
  if (data?.type && node.type && data.type !== node.type) return null;
  const type = data?.type || node.type, nodeFile = typeof node.file === 'string' ? node.file : node.file?.path;
  if (data?.file && nodeFile && data.file !== nodeFile) return null;
  const file = data?.file || nodeFile;
  if (file && (!type || type === 'file')) {
    if ((path && path !== file && path !== view.file?.path) ||
        encloses(card, embeddedParent)) return null;
    return { view, canvas, card, node, file };
  }
  if (file || (type && type !== 'text') || /\.md$/i.test(path || '')) return null;
  if (embedded && (linkedEmbed ||
      // The native markdown-embed itself is a text-card shell, not a linked note.
      (embed !== node.child?.containerEl && embed !== node.contentEl &&
        !exactTable(data?.text ?? node.text, id, baseline)))) return null;
  return { view, canvas, card, node };
}
function stillOwnsCanvas(app, target) {
  return target.canvas.readonly !== true &&
    canvasLeaves(app).some(({ view }) => view === target.view && view.canvas === target.canvas) &&
    [...(target.canvas.nodes?.values?.() || [])].includes(target.node);
}
function wrapEditor(editor) {
  if (!editor?.getValue || !editor?.replaceRange) return null;
  return { read: () => editor.getValue(), replace: (from, to, body) => editor.replaceRange(body, { line: from, ch: 0 }, { line: to, ch: 0 }) };
}
function nativeCardSource(target) {
  const { card, node } = target, child = node.child;
  if (!child || !encloses(card, child.containerEl) || (child.node && child.node !== node)) return null;
  if (typeof child.getMode === 'function' && child.getMode() !== 'source') return null;
  return wrapEditor(child.editor);
}
function cardEditorElements(target, widgetEl) {
  const root = target.card;
  const inWidgetFrame = widgetEl?.ownerDocument !== root?.ownerDocument ? widgetEl?.ownerDocument : null;
  const roots = [root, inWidgetFrame];
  return [...new Set(roots.flatMap((r) => [...(r?.querySelectorAll?.('.cm-editor') || [])]))].filter((el) => {
    const embed = closestAcrossFrames(el, EMBED);
    return canvasCardOf(el) === root && (!encloses(root, embed) ||
      embed === target.node.child?.containerEl || embed === target.node.contentEl) &&
      !encloses(root, embed && closestAcrossFrames(embed.parentElement || frameHost(embed), EMBED));
  });
}
function canvasSourceEditor(target, preferred, widgetEl) {
  const native = nativeCardSource(target);
  if (native) return native;
  if (target.node.isEditing === false) return null;
  const root = target.card;
  const els = cardEditorElements(target, widgetEl);
  const views = [...new Set(els.map((el) => {
    const content = el.querySelector('.cm-content');
    return findCodeMirror?.(el) || content?.cmTile?.root?.view || el.cmTile?.root?.view || content?.cmView?.view || el.cmView?.view;
  }).filter((v) => v?.state?.doc && typeof v.dispatch === 'function' && encloses(root, v.dom)))];
  if (views.length === 1) {
    const view = views[0];
    return {
      read: () => view.state.doc.toString(),
      replace(from, to, insert) { view.dispatch({ changes: { from: view.state.doc.line(from + 1).from, to: view.state.doc.line(to + 1).from, insert } }); },
    };
  }
  if (views.length === 0 && els.length === 1 && preferred?.getValue && preferred?.replaceRange && target.node.isEditing !== false) {
    return wrapEditor(preferred);
  }
  return null;
}

/* ---------- inserting ---------- */

// Works out what to write when a table is inserted at (line, ch).
function buildInsert(lineText, ch, model, removeTo = ch, hasNextLine = false) {
  const typed = lineText.slice(0, ch);
  const after = lineText.slice(removeTo);
  const full = typed + after;
  const quote = (full.match(/^(?:[ \t]*>[ \t]?)*/) || [''])[0];
  const list = full.slice(quote.length).match(LIST);
  let head = [];
  let first;
  let indent;
  let tail;
  if (list) {
    const [, lead, marker, padding, existing] = list;
    const pad = padding || ' ';
    indent = continuation(quote, lead, marker + pad);
    if (!existing.trim()) {
      // A bare list item owns the opening fence itself. Using a tab here can
      // make a deep list's fence look like an indented code block instead.
      const opening = quote + lead + marker + ' ';
      first = opening;
      indent = continuation(quote, lead, marker + ' ');
    } else {
      // Keep the whole bullet text in place (including task markers and any
      // text to the right of the cursor); the table is a block in that item.
      head = [quote + lead + marker + pad + existing];
      first = indent;
    }
    // Reuse the next line for the caret instead of inserting a blank line
    // between sibling bullets. An extra blank would loosen the whole list.
    tail = hasNextLine ? null : '';
  } else {
    const typedQuote = (typed.match(/^(?:[ \t]*>[ \t]?)*/) || [''])[0];
    const rest = typed.slice(typedQuote.length);
    indent = typedQuote + rest.match(/^[ \t]*/)[0];
    if (rest.trim()) head = [typed];
    first = indent;
    tail = indent + after.trimStart();
  }
  const lines = [
    ...head,
    first + '```' + LANG,
    ...serialize(model).split('\n').map((l) => indent + l),
    indent + '```',
  ];
  const cursorLine = lines.length;
  if (tail !== null) lines.push(tail);
  return { text: lines.join('\n'), cursorLine, cursorCh: list ? 0 : indent.length };
}

/* ---------- the table on screen ---------- */

class RealTable extends MarkdownRenderChild {
  constructor(plugin, el, source, ctx) {
    super(el);
    this.plugin = plugin;
    this.ctx = ctx;
    this.model = parse(source, plugin.settings.columnWidth);
    this.originalId = this.model.id;
    this.baseline = bodyKey(source);
    this.saving = null;
    this.saveError = false;
    this.dirty = false;
    if (!this.model.id) this.model.id = newId();
    this.timer = null;
    this.timerDue = Infinity;
    this.owner = null;
    this.inCanvas = /\.canvas$/i.test(ctx.sourcePath || '');
    this.composing = false;
    this.cells = [];
  }

  onload() {
    const el = this.containerEl;
    el.addClass('real-table');
    // Keep the note editor from reacting to what happens inside the table.
    for (const type of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'paste', 'cut', 'copy', 'mousedown', 'click', 'dblclick', 'contextmenu']) {
      this.registerDomEvent(el, type, (e) => e.stopPropagation());
    }
    this.registerDomEvent(el, 'focusout', (e) => {
      if (!el.contains(e.relatedTarget)) {
        this.composing = false;
        this.scheduleSave(0);
      }
    });
    this.inCanvas ||= Boolean(canvasCardOf(el));
    this.owner = resolveCanvas(this.plugin.app, el, this.ctx.sourcePath, this.originalId, this.baseline);
    this.plugin.tables.add(this);
    this.render();
    const edit = this.plugin.canvasCell;
    if (edit && edit.id === this.model.id &&
        (edit.card === canvasCardOf(el) || (edit.widget.owner?.node && edit.widget.owner.node === this.owner?.node)) &&
        (edit.widget.pendingBody === this.baseline || edit.widget.baseline === this.baseline) &&
        this.cells[edit.row]?.[edit.col]) {
      // The card re-rendered the table. Keep the same textarea, its DOM focus,
      // and any newer text entered while the captured source was saving.
      if (edit.widget.composing) this.composing = true;
      if (edit.widget.dirty) this.dirty = true;
      edit.widget = this;
      this.model.rows[edit.row][edit.col] = edit.input.value;
      if (this.dirty && !this.composing) this.scheduleSave(SAVE_DELAY);
    }
    this.registerDomEvent(el.ownerDocument, 'pointerdown', () => {
      this.plugin.pendingFocus = null;
    }, true);
    const prior = this.owner && this.originalId && this.plugin.canvasRecovery?.get(this.owner.node)?.get(this.originalId);
    if (prior) this.showRecovery(prior);
    const want = this.plugin.canvasCell ? null : this.plugin.pendingFocus;
    const scope = editorScopeOf(el);
    const sameCanvasNode = want?.owner && this.owner?.node === want.owner.node && this.owner?.canvas === want.owner.canvas;
    if (want && want.id === this.model.id && (want.scope === scope || sameCanvasNode) &&
        (scope || want.doc === el.ownerDocument) && Date.now() < want.until) {
      const restore = () => {
        const doc = el.ownerDocument, active = doc?.activeElement;
        if (!el.isConnected || this.plugin.pendingFocus !== want || !focusedWithin(doc, scope)) return;
        const sameEditor = active?.closest?.('.cm-content') &&
          (scope ? editorScopeOf(active) === scope : active === want.editor);
        if (active && active !== doc?.body && active.isConnected && !sameEditor && !encloses(el, active)) return;
        this.focusCell(want.row, want.col, want.caret);
        this.plugin.pendingFocus = null;
      };
      // Let the native editor finish its synchronous redraw before restoring
      // the cell; the active element may temporarily be the same CM editor.
      Promise.resolve().then(restore);
      window.setTimeout(restore, 30);
    }
  }

  onunload() {
    if (this.composing) {
      this.composing = false;
      for (const [row, cells] of this.cells.entries()) for (const [col, cell] of cells.entries()) {
        if (cell.dataset.editing === '1') { this.model.rows[row][col] = this.readCell(cell); this.dirty = true; }
      }
    }
    this.flush();
    this.plugin.tables.delete(this);
  }

  render() {
    const el = this.containerEl;
    const m = this.model;
    el.empty();
    const scroll = el.createDiv({ cls: 'real-table-scroll' });
    this.table = scroll.createEl('table', { cls: 'real-table-grid' });
    const group = this.table.createEl('colgroup');
    this.cols = m.widths.map((w) => {
      const col = group.createEl('col');
      col.style.width = `${w}px`;
      return col;
    });
    this.fitTable();
    const body = this.table.createEl('tbody');
    this.cells = m.rows.map((row, r) => {
      const tr = body.createEl('tr');
      if (m.heights[r]) tr.style.height = `${m.heights[r]}px`;
      return row.map((_, c) => this.makeCell(tr, r, c));
    });
    if (this.saveError) this.showRecovery();
  }

  fitTable() {
    this.table.style.width = `${this.model.widths.reduce((a, b) => a + b, 0)}px`;
  }

  makeCell(tr, r, c) {
    const td = tr.createEl(r === 0 ? 'th' : 'td');
    const cell = td.createDiv({ cls: 'real-table-cell' });
    if (!this.inCanvas) cell.setAttribute('contenteditable', 'true');
    cell.setAttribute('tabindex', '0');
    this.showRendered(cell, r, c);
    if (this.inCanvas) {
      cell.addEventListener('pointerdown', (e) => {
        if (e.button || e.target.closest('a')) return;
        e.preventDefault();
        e.stopPropagation();
        this.openCanvasCell(r, c);
      });
      cell.addEventListener('focus', () => {
        if (!cell.querySelector('a')) this.openCanvasCell(r, c);
      });
      cell.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); this.openCanvasCell(r, c); }
      });
    }

    cell.addEventListener('focus', () => {
      if (this.inCanvas) return;
      cell.dataset.editing = '1';
      cell.textContent = this.model.rows[r][c];
      this.setCaret(cell, cell.textContent.length);
      this.typed = false;
    });
    cell.addEventListener('blur', () => {
      if (this.inCanvas) return;
      if (this.composing) { this.composing = false; this.model.rows[r][c] = this.readCell(cell); this.changed(0); }
      delete cell.dataset.editing;
      this.showRendered(cell, r, c);
    });
    cell.addEventListener('compositionstart', () => { this.composing = true; });
    cell.addEventListener('compositionend', () => {
      this.composing = false;
      if (cell.dataset.editing === '1') { this.model.rows[r][c] = this.readCell(cell); this.changed(0); }
    });
    cell.addEventListener('input', () => {
      if (!this.typed) this.remember();
      this.typed = true;
      this.model.rows[r][c] = this.readCell(cell);
      this.changed(SAVE_DELAY);
    });
    cell.addEventListener('paste', (e) => {
      e.preventDefault();
      this.insertText(cell, e.clipboardData.getData('text/plain').replace(/\r/g, ''));
    });
    cell.addEventListener('keydown', (e) => { if (!this.inCanvas) this.onKey(e, r, c); });
    cell.addEventListener('click', (e) => {
      const link = e.target.closest('a');
      if (!link) return;
      e.preventDefault();
      const href = link.dataset.href || link.getAttribute('href');
      if (link.classList.contains('internal-link')) this.plugin.app.workspace.openLinkText(href, this.ctx.sourcePath);
      else window.open(href);
    });
    // A link should open on click instead of switching the cell to editing.
    cell.addEventListener('mousedown', (e) => {
      if (!cell.dataset.editing && e.target.closest('a')) e.preventDefault();
    });
    td.addEventListener('contextmenu', (e) => this.showMenu(e, r, c));

    this.addHandle(td, 'real-table-col-handle', 'x', c);
    this.addHandle(td, 'real-table-row-handle', 'y', r);
    return cell;
  }

  openCanvasCell(row, col, caret) {
    const cell = this.cells[row]?.[col];
    if (!cell?.isConnected) return;
    const previous = this.plugin.canvasCell;
    if (previous?.widget === this && previous.row === row && previous.col === col) {
      previous.input.focus({ preventScroll: true });
      return;
    }
    previous?.finish();
    this.plugin.pendingFocus = null;
    const doc = topDocument(cell.ownerDocument), win = doc.defaultView;
    const input = doc.createElement('textarea');
    const session = { id: this.model.id, widget: this, card: canvasCardOf(cell), input, row, col, typed: false };
    input.className = 'real-table-canvas-input';
    input.setAttribute('aria-label', `Real Table row ${row + 1}, column ${col + 1}`);
    input.value = this.model.rows[row][col];
    const start = caret ?? input.value.length;
    this.plugin.canvasCell = session;
    const update = () => {
      const target = session.widget;
      if (!target.model.rows[row] || target.model.rows[row][col] === input.value) return;
      if (!session.typed) target.remember();
      session.typed = true;
      target.model.rows[row][col] = input.value;
      target.changed(SAVE_DELAY);
    };
    let frame, missingAt = 0, lastLayout, lastCell;
    session.finish = () => {
      if (this.plugin.canvasCell !== session) return;
      this.plugin.canvasCell = null;
      win.cancelAnimationFrame(frame);
      session.widget.composing = false;
      update();
      input.remove();
      session.widget.scheduleSave(0);
      const display = session.widget.cells[row]?.[col];
      if (display?.isConnected) session.widget.showRendered(display, row, col);
    };
    const place = () => {
      const display = session.widget.cells[row]?.[col];
      if (display?.isConnected) {
        missingAt = 0;
        const { left, top, width, height } = outerRect(display, doc);
        const layout = [left, top, width, height, win.innerHeight, input.value];
        if (lastCell !== display || layout.some((v, i) => v !== lastLayout?.[i])) {
          const style = display.ownerDocument.defaultView.getComputedStyle(display);
          Object.assign(input.style, { left: left + 'px', top: top + 'px', width: Math.max(width, 48) + 'px',
            minHeight: Math.max(height, 26) + 'px', fontFamily: style.fontFamily, fontSize: style.fontSize, height: 'auto' });
          const maxHeight = Math.max(32, Math.min(220, win.innerHeight - top - 4));
          input.style.height = Math.min(maxHeight, Math.max(height, 26, input.scrollHeight + 2)) + 'px';
          lastLayout = layout;
          lastCell = display;
        }
      } else {
        missingAt ||= Date.now();
        if (Date.now() - missingAt > 1000) { session.finish(); return; }
      }
      frame = win.requestAnimationFrame(place);
    };
    input.addEventListener('input', update);
    input.addEventListener('blur', session.finish);
    input.addEventListener('compositionstart', () => { session.widget.composing = true; });
    input.addEventListener('compositionend', () => { session.widget.composing = false; update(); session.widget.scheduleSave(0); });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        session.finish();
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey) ||
          (e.altKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Backspace'].includes(e.key))) {
        session.widget.onKey(e, row, col);
      }
    });
    for (const event of ['pointerdown', 'mousedown', 'click', 'beforeinput', 'input', 'keyup', 'keypress', 'paste', 'copy', 'cut']) {
      input.addEventListener(event, (e) => e.stopPropagation());
    }
    doc.body.append(input);
    place();
    input.focus({ preventScroll: true });
    input.setSelectionRange(start, start);
  }

  showRendered(cell, r, c) {
    const text = this.model.rows[r] ? this.model.rows[r][c] : '';
    cell.textContent = '';
    // Rendering is async; a child box means late output never lands in a cell being edited.
    if (text) MarkdownRenderer.render(this.plugin.app, text, cell.createDiv(), this.ctx.sourcePath, this);
  }

  readCell(cell) {
    if ([...cell.childNodes].every((n) => n.nodeType === 3)) return cell.textContent;
    // innerText adds one trailing newline for the browser's own placeholder break.
    return cell.innerText.replace(/\n$/, '');
  }

  setCaret(cell, offset) {
    const doc = cell.ownerDocument;
    const range = doc.createRange();
    const walker = doc.createTreeWalker(cell, 4 /* SHOW_TEXT */);
    let left = offset;
    let node = walker.nextNode();
    while (node && left > node.length) {
      left -= node.length;
      node = walker.nextNode();
    }
    if (node) range.setStart(node, left);
    else range.selectNodeContents(cell);
    range.collapse(!!node);
    const sel = cell.ownerDocument.defaultView?.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }

  getCaret(cell) {
    const sel = cell.ownerDocument.defaultView?.getSelection();
    if (!sel?.rangeCount || !cell.contains(sel.anchorNode)) return 0;
    const range = cell.ownerDocument.createRange();
    range.selectNodeContents(cell);
    range.setEnd(sel.anchorNode, sel.anchorOffset);
    if ([...cell.childNodes].every((n) => n.nodeType === 3)) return range.toString().length;
    // Contenteditable represents multiline input with divs and breaks.
    // Range.toString() counts only text nodes, so it loses those newlines.
    const doc = cell.ownerDocument;
    const probe = doc.createElement('div');
    probe.style.cssText = 'position:fixed;left:-99999px;top:0;white-space:pre-wrap;opacity:0;pointer-events:none';
    probe.append(range.cloneContents());
    doc.body.append(probe);
    try { return this.readCell(probe).length; }
    finally { probe.remove(); }
  }

  insertText(cell, text) {
    cell.ownerDocument.execCommand('insertText', false, text);
  }

  focusCell(r, c, caret) {
    const row = this.cells[Math.max(0, Math.min(r, this.cells.length - 1))];
    const cell = row[Math.max(0, Math.min(c, row.length - 1))];
    if (this.inCanvas) {
      this.openCanvasCell(this.cells.indexOf(row), row.indexOf(cell), caret);
      return;
    }
    cell.focus({ preventScroll: true });
    if (caret !== undefined) this.setCaret(cell, Math.min(caret, cell.textContent.length));
  }

  position() {
    for (let r = 0; r < this.cells.length; r++) {
      const c = this.cells[r].indexOf(this.containerEl.ownerDocument?.activeElement);
      if (c >= 0) return { r, c };
    }
    return null;
  }

  onKey(e, r, c) {
    if (e.isComposing) return;
    const rows = this.model.rows.length;
    const cols = this.model.widths.length;
    const cell = this.cells[r][c];
    const mod = e.ctrlKey || e.metaKey;
    const done = () => e.preventDefault();

    if (mod && !e.altKey && e.key.toLowerCase() === 'z') { done(); this.undo(e.shiftKey, r, c); return; }
    if (mod && !e.altKey && e.key.toLowerCase() === 'y') { done(); this.undo(true, r, c); return; }

    if (e.altKey && !mod) {
      const actions = {
        ArrowRight: () => this.insertColumn(c + 1, r),
        ArrowLeft: () => this.insertColumn(c, r),
        ArrowDown: () => this.insertRow(r + 1, c),
        ArrowUp: () => this.insertRow(r, c),
        Backspace: () => (e.shiftKey ? this.deleteColumn(c, r) : this.deleteRow(r, c)),
      };
      if (actions[e.key]) { done(); actions[e.key](); }
      return;
    }

    if (e.key === 'Tab') {
      done();
      if (e.shiftKey) {
        if (c > 0) this.focusCell(r, c - 1);
        else if (r > 0) this.focusCell(r - 1, cols - 1);
      } else if (c < cols - 1) this.focusCell(r, c + 1);
      else if (r < rows - 1) this.focusCell(r + 1, 0);
      else this.insertRow(rows, 0);
    } else if (e.key === 'Enter') {
      done();
      if (mod) this.leave();
      else if (e.shiftKey) this.insertText(cell, '\n');
      else if (r < rows - 1) this.focusCell(r + 1, c);
      else this.insertRow(rows, c);
    } else if (e.key === 'Escape') {
      done();
      this.leave();
    } else if (e.key === 'ArrowUp' && !e.shiftKey && this.getCaret(cell) === 0 && r > 0) {
      done();
      this.focusCell(r - 1, c);
    } else if (e.key === 'ArrowDown' && !e.shiftKey && this.getCaret(cell) >= cell.textContent.length && r < rows - 1) {
      done();
      this.focusCell(r + 1, c);
    }
  }

  /* ----- changing the shape ----- */

  snapshot() {
    const { rows, widths, heights } = this.model;
    return JSON.stringify({ rows, widths, heights });
  }

  stacks() {
    const all = this.plugin.history;
    if (!all.has(this.model.id)) all.set(this.model.id, { undo: [], redo: [] });
    return all.get(this.model.id);
  }

  remember() {
    const s = this.stacks();
    s.undo.push(this.snapshot());
    if (s.undo.length > 100) s.undo.shift();
    s.redo.length = 0;
  }

  undo(redo, r, c) {
    const s = this.stacks();
    const from = redo ? s.redo : s.undo;
    if (!from.length) return;
    (redo ? s.undo : s.redo).push(this.snapshot());
    this.redraw(() => Object.assign(this.model, JSON.parse(from.pop())), r, c);
  }

  redraw(change, r, c) {
    if (this.plugin.canvasCell?.widget === this) this.plugin.canvasCell.finish();
    // Drop editing state first so a late blur cannot write into the new layout.
    const active = this.containerEl.ownerDocument?.activeElement;
    if (active && this.containerEl.contains(active)) active.blur();
    change();
    this.render();
    this.focusCell(r, c);
    this.changed(SAVE_DELAY);
  }

  insertRow(at, c) {
    this.remember();
    this.redraw(() => {
      this.model.rows.splice(at, 0, this.model.widths.map(() => ''));
      this.model.heights.splice(at, 0, 0);
    }, at, c);
  }

  insertColumn(at, r) {
    this.remember();
    this.redraw(() => {
      for (const row of this.model.rows) row.splice(at, 0, '');
      this.model.widths.splice(at, 0, this.plugin.settings.columnWidth);
    }, r, at);
  }

  deleteRow(at, c) {
    if (this.model.rows.length < 2) return;
    this.remember();
    this.redraw(() => {
      this.model.rows.splice(at, 1);
      this.model.heights.splice(at, 1);
    }, at, c);
  }

  deleteColumn(at, r) {
    if (this.model.widths.length < 2) return;
    this.remember();
    this.redraw(() => {
      for (const row of this.model.rows) row.splice(at, 1);
      this.model.widths.splice(at, 1);
    }, r, at);
  }

  tableMarkdown() {
    return '```' + LANG + '\n' + serialize(this.model) + '\n```';
  }

  showRecovery(draft) {
    const prior = this.containerEl.querySelector('.real-table-recovery textarea');
    if (prior) { prior.value = draft || this.tableMarkdown(); return; }
    const box = this.containerEl.createDiv({ cls: 'real-table-recovery' });
    box.createEl('p', { text: 'Table edits aren’t saved. Copy the table into a separate note before closing this one.' });
    const copy = box.createEl('button', { text: 'Copy table Markdown', attr: { type: 'button' } });
    const fallback = box.createEl('textarea', { attr: { readonly: '', 'aria-label': 'Unsaved table Markdown', rows: '5' } });
    fallback.value = draft || this.tableMarkdown();
    copy.addEventListener('click', async () => {
      if (!draft) fallback.value = this.tableMarkdown();
      try {
        await navigator.clipboard.writeText(fallback.value);
        new Notice('Real Table: table Markdown copied.');
      } catch {
        fallback.focus();
        fallback.select();
      }
    });
  }

  showMenu(e, r, c) {
    e.preventDefault();
    const menu = new Menu();
    const add = (title, icon, fn) => menu.addItem((i) => i.setTitle(title).setIcon(icon).onClick(fn));
    add('Insert row above', 'arrow-up', () => this.insertRow(r, c));
    add('Insert row below', 'arrow-down', () => this.insertRow(r + 1, c));
    add('Insert column left', 'arrow-left', () => this.insertColumn(c, r));
    add('Insert column right', 'arrow-right', () => this.insertColumn(c + 1, r));
    menu.addSeparator();
    add('Delete row', 'trash', () => this.deleteRow(r, c));
    add('Delete column', 'trash', () => this.deleteColumn(c, r));
    menu.addSeparator();
    add('Reset all sizes', 'rotate-ccw', () => {
      this.remember();
      this.redraw(() => {
        this.model.widths.fill(this.plugin.settings.columnWidth);
        this.model.heights.fill(0);
      }, r, c);
    });
    menu.showAtMouseEvent(e);
  }

  /* ----- resizing ----- */

  addHandle(td, cls, axis, index) {
    const handle = td.createDiv({ cls });
    handle.setAttribute('contenteditable', 'false');
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const horizontal = axis === 'x';
      const start = horizontal ? e.clientX : e.clientY;
      const tr = td.parentElement;
      const size = horizontal ? this.model.widths[index] : tr.getBoundingClientRect().height;
      this.remember();
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const delta = (horizontal ? ev.clientX : ev.clientY) - start;
        const next = Math.round(Math.max(horizontal ? MIN_W : MIN_H, size + delta));
        if (horizontal) {
          this.model.widths[index] = next;
          this.cols[index].style.width = `${next}px`;
          this.fitTable();
        } else {
          this.model.heights[index] = next;
          tr.style.height = `${next}px`;
        }
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        this.changed(100);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      this.remember();
      if (axis === 'x') {
        this.model.widths[index] = this.plugin.settings.columnWidth;
        this.cols[index].style.width = `${this.model.widths[index]}px`;
        this.fitTable();
      } else {
        this.model.heights[index] = 0;
        td.parentElement.style.height = '';
      }
      this.changed(100);
    });
  }

  /* ----- saving ----- */

  changed(delay) {
    this.dirty = true;
    if (!this.owner && canvasCardOf(this.containerEl)) {
      this.inCanvas = true;
      this.owner = resolveCanvas(this.plugin.app, this.containerEl, this.ctx.sourcePath, this.originalId, this.baseline);
    }
    const recovery = this.saveError && this.containerEl.querySelector('.real-table-recovery textarea');
    if (recovery) recovery.value = this.tableMarkdown();
    this.scheduleSave(delay);
  }

  scheduleSave(delay) {
    const due = Date.now() + delay;
    if (!this.dirty || this.composing || (this.timer != null && this.timerDue <= due)) return;
    window.clearTimeout(this.timer);
    this.timerDue = due;
    this.timer = window.setTimeout(() => {
      this.timer = null; this.timerDue = Infinity;
      void this.flush();
    }, delay);
  }

  async flush() {
    if (this.composing) return true;
    if (this.saving) return this.saving;
    const run = Promise.resolve().then(async () => {
      while (this.dirty && !this.composing) if (!await this.saveNow()) return false;
      return true;
    });
    this.saving = run;
    try { return await run; }
    finally { if (this.saving === run) this.saving = null; }
  }

  async saveNow() {
    window.clearTimeout(this.timer);
    this.timer = null; this.timerDue = Infinity;
    // Only real edits are written, so a hand-edited block is never overwritten.
    if (!this.dirty) return true;
    this.dirty = false;
    const text = serialize(this.model);
    this.pendingBody = bodyKey(text);
    // Saving redraws the block, so note where the cursor is to put it back.
    const at = this.containerEl.isConnected ? this.position() : null;
    if (at) {
      const doc = this.containerEl.ownerDocument;
      const scope = editorScopeOf(this.containerEl);
      const cell = this.cells[at.r][at.c];
      const anchor = doc.defaultView?.getSelection()?.anchorNode;
      this.plugin.pendingFocus = { id: this.model.id, row: at.r, col: at.c,
        caret: cell.contains(anchor) ? this.getCaret(cell) : this.readCell(cell).length,
        owner: this.owner, scope, doc, until: Date.now() + 2000 };
    }
    let ok = false;
    try {
      ok = await this.plugin.write(this.ctx, this.containerEl, this.originalId, this.baseline, text, this);
    } catch (error) {
      console.error('Real Table save failed:', error);
    }
    if (ok) {
      if (this.owner && this.originalId) this.plugin.canvasRecovery?.get(this.owner.node)?.delete(this.originalId);
      this.originalId = this.model.id;
      this.baseline = bodyKey(text);
      this.saveError = false;
      this.containerEl.querySelector('.real-table-recovery')?.remove();
    } else {
      this.dirty = true;
      if (this.plugin.pendingFocus?.id === this.model.id) this.plugin.pendingFocus = null;
      if (!this.saveError) new Notice('Real Table: edits are not saved. Copy them before closing or reloading this note.');
      this.saveError = true;
      if (this.owner && this.originalId && this.plugin.canvasRecovery) {
        const drafts = this.plugin.canvasRecovery.get(this.owner.node) || new Map();
        drafts.set(this.originalId, this.tableMarkdown());
        this.plugin.canvasRecovery.set(this.owner.node, drafts);
      }
      if (this.containerEl.isConnected) this.showRecovery();
    }
    this.pendingBody = null;
    return ok;
  }

  leave() {
    if (this.plugin.pendingFocus?.id === this.model.id) this.plugin.pendingFocus = null;
    const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
    this.containerEl.ownerDocument?.activeElement?.blur();
    this.flush().then((ok) => {
      if (!ok || !view || view.file?.path !== this.ctx.sourcePath || view.getMode() !== 'source') return;
      const editor = view.editor;
      const block = pickBlock(editor.getValue().split('\n'), this.model.id);
      if (!block) return;
      if (block.end === editor.lastLine()) editor.replaceRange('\n' + block.indent, { line: block.end, ch: editor.getLine(block.end).length });
      editor.setCursor({ line: block.end + 1, ch: editor.getLine(block.end + 1).length });
      editor.focus();
    });
  }
}

/* ---------- "/real table" ---------- */

class SlashSuggest extends EditorSuggest {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onTrigger(cursor, editor) {
    const match = editor.getLine(cursor.line).slice(0, cursor.ch).match(/(?:^|\s)\/([a-z ]*)$/i);
    if (!match) return null;
    const query = match[1].toLowerCase().replace(/ /g, '');
    if (!'realtable'.startsWith(query)) return null;
    return { start: { line: cursor.line, ch: cursor.ch - match[1].length - 1 }, end: cursor, query };
  }

  getSuggestions() {
    return ['Real table'];
  }

  renderSuggestion(value, el) {
    el.setText(value);
  }

  selectSuggestion() {
    const { editor, start, end } = this.context;
    this.close();
    this.plugin.insertTable(editor, undefined, { start, end });
  }
}

/* ---------- plugin ---------- */

class RealTableSettings extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display() {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName('Default column width')
      .setDesc('Width in pixels of new columns.')
      .addSlider((s) => s
        .setLimits(80, 500, 10)
        .setValue(this.plugin.settings.columnWidth)
        .setDynamicTooltip()
        .onChange(async (v) => {
          this.plugin.settings.columnWidth = v;
          await this.plugin.saveData(this.plugin.settings);
        }));
  }
}

module.exports = class RealTablePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.tables = new Set();
    this.history = new Map();
    this.pendingFocus = null;
    this.canvasEditors = new WeakMap();
    this.canvasRecovery = new WeakMap();
    this.canvasCell = null;

    this.registerMarkdownCodeBlockProcessor(LANG, (source, el, ctx) => {
      ctx.addChild(new RealTable(this, el, source, ctx));
    });
    this.registerEditorSuggest(new SlashSuggest(this));
    this.addSettingTab(new RealTableSettings(this));

    this.addCommand({
      id: 'insert',
      name: 'Insert table',
      editorCallback: (editor) => this.insertTable(editor),
    });
    this.addCommand({
      id: 'convert',
      name: 'Convert Markdown table at cursor',
      editorCallback: (editor) => this.convertTable(editor),
    });

    this.registerDomEvent(window, 'blur', () => this.tables.forEach((t) => t.flush()));
    if (typeof document !== 'undefined') {
      this.registerDomEvent(document, 'pointerdown', () => {
        this.pendingFocus = null;
      }, true);
    }
  }

  onunload() {
    this.canvasCell?.finish();
  }

  insertTable(editor, rows, trigger) {
    const cursor = trigger?.start || editor.getCursor();
    if (trigger && trigger.end.line !== cursor.line) return;
    let focus = typeof document === 'undefined' ? null : document.activeElement;
    try {
      for (let depth = 0; focus?.tagName === 'IFRAME' && focus.contentDocument?.activeElement && depth < 8; depth++) focus = focus.contentDocument.activeElement;
    } catch {}
    if (canvasCardOf(focus)) {
      const card = resolveCanvas(this.app, focus, '', '', '');
      if (card && !card.file) this.canvasEditors.set(card.node, editor);
    }
    const model = normalize({ id: newId(), widths: [], heights: [], rows: rows || [['', '', ''], ['', '', ''], ['', '', '']] }, this.settings.columnWidth);
    const ins = buildInsert(editor.getLine(cursor.line), cursor.ch, model, trigger?.end.ch, cursor.line < (editor.lastLine?.() ?? cursor.line));
    this.pendingFocus = { id: model.id, row: 0, col: 0, scope: editorScopeOf(focus), doc: focus?.ownerDocument, editor: focus?.closest?.('.cm-content'), until: Date.now() + 2000 };
    const from = { line: cursor.line, ch: 0 };
    const to = { line: cursor.line, ch: editor.getLine(cursor.line).length };
    const caret = { line: cursor.line + ins.cursorLine, ch: ins.cursorCh };
    // Apply the final cursor position with the insertion. Live Preview should
    // not render an intermediate transaction with the caret inside the fence.
    if (typeof editor.transaction === 'function') editor.transaction({ changes: [{ from, to, text: ins.text }], selection: { from: caret, to: caret } });
    else {
      editor.replaceRange(ins.text, from, to);
      editor.setCursor(caret);
    }
  }

  convertTable(editor) {
    const isRow = (n) => n >= 0 && n <= editor.lastLine() && /^[ \t>]*\|.*\|[ \t]*$/.test(editor.getLine(n));
    let from = editor.getCursor().line;
    if (!isRow(from)) return new Notice('Real Table: put the cursor inside a Markdown table first.');
    let to = from;
    while (isRow(from - 1)) from--;
    while (isRow(to + 1)) to++;
    const indent = editor.getLine(from).match(/^[ \t>]*/)[0];
    const rows = [];
    for (let n = from; n <= to; n++) {
      const line = editor.getLine(n).replace(/^[ \t>]*/, '').trim();
      if (/^\|[\s:|-]+\|$/.test(line) && line.includes('-')) continue;
      rows.push(splitRow(line).map((s) => s.trim().replace(/<br\s*\/?>/gi, '\n')));
    }
    editor.replaceRange(indent, { line: from, ch: 0 }, { line: to, ch: editor.getLine(to).length });
    editor.setCursor({ line: from, ch: indent.length });
    this.insertTable(editor, rows);
  }

  async write(ctx, el, originalId, baseline, text, widget) {
    let path = ctx.sourcePath;
    const card = canvasCardOf(el);
    const resolved = resolveCanvas(this.app, el, path, originalId, baseline);
    const previous = widget?.owner;
    if (previous && resolved && (previous.view !== resolved.view || previous.node !== resolved.node || previous.file !== resolved.file)) return false;
    const target = resolved || (previous && !el.isConnected && stillOwnsCanvas(this.app, previous) ? previous : null);
    if (target && widget) widget.owner = target;
    if (target && !target.file) {
      if (!stillOwnsCanvas(this.app, target)) return false;
      const { node, canvas } = target;
      const live = canvasSourceEditor(target, this.canvasEditors?.get(node), el);
      if (live || node.isEditing === true || (node.isEditing !== false && cardEditorElements(target, el).length > 0)) {
        if (!live) return false;
        const lines = live.read().split('\n');
        const block = locateForWrite(lines, originalId, baseline, text);
        if (block === undefined) return false;
        if (block) live.replace(block.start + 1, block.end, text.split('\n').map((line) => block.indent + line).join('\n') + '\n');
        return true;
      }
      const data = nodeData(node), raw = data?.text ?? node.text;
      if (typeof raw !== 'string' || typeof canvas.requestSave !== 'function') return false;
      const lines = raw.split(/\r?\n/);
      const block = locateForWrite(lines, originalId, baseline, text);
      if (block === undefined) return false;
      if (block === null) return true;
      lines.splice(block.start + 1, block.end - block.start - 1, ...text.split('\n').map((line) => block.indent + line));
      const next = lines.join(raw.includes('\r\n') ? '\r\n' : '\n');
      if (typeof node.setText === 'function') node.setText(next);
      else if (data?.type === 'text' && typeof node.setData === 'function') node.setData({ ...data, text: next });
      else return false;
      if ((nodeData(node)?.text ?? node.text) !== next) return false;
      await canvas.requestSave();
      return true;
    }
    if (target?.file) {
      if (!stillOwnsCanvas(this.app, target)) return false;
      const live = nativeCardSource(target);
      if (live) {
        const block = locateForWrite(live.read().split('\n'), originalId, baseline, text);
        if (block === undefined) return false;
        if (block) live.replace(block.start + 1, block.end, text.split('\n').map((line) => block.indent + line).join('\n') + '\n');
        return true;
      }
      if (target.node.isEditing === true || cardEditorElements(target, el).length) return false;
      path = target.file;
    }
    else if (card || widget?.inCanvas || !path || /\.canvas$/i.test(path)) return false;
    const views = this.app.workspace.getLeavesOfType('markdown')
      .map((leaf) => leaf.view)
      .filter((view) => view.file?.path === path && view.getMode() === 'source');
    const owning = views.find((view) => view.containerEl?.contains(el));
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    // Use live editor content for source mode (also when a synced editor has
    // unsaved changes). Don't overwrite the vault behind an open editor.
    if (!owning && views.length > 1) return false;
    const view = owning ?? (views.includes(active) ? active : views[0]);
    if (view) {
      const editor = view.editor;
      const lines = editor.getValue().split('\n');
      const block = locateForWrite(lines, originalId, baseline, text);
      if (block === undefined) return false;
      if (block === null) return true;
      const body = text.split('\n').map((line) => block.indent + line).join('\n') + '\n';
      editor.replaceRange(body, { line: block.start + 1, ch: 0 }, { line: block.end, ch: 0 });
      return true;
    }
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!file || (file.extension && file.extension !== 'md')) return false;
    let found = false;
    await this.app.vault.process(file, (data) => {
      const lines = data.split(/\r?\n/);
      const block = locateForWrite(lines, originalId, baseline, text);
      found = block !== undefined;
      if (!block) return data;
      lines.splice(block.start + 1, block.end - block.start - 1,
        ...text.split('\n').map((line) => block.indent + line));
      return lines.join(data.includes('\r\n') ? '\r\n' : '\n');
    });
    return found;
  }
};

module.exports.helpers = { parse, serialize, findBlocks, buildInsert, resolveCanvas };
