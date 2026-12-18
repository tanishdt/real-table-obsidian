'use strict';
const { Plugin, PluginSettingTab, Setting, MarkdownView, MarkdownRenderer, MarkdownRenderChild, EditorSuggest, Menu, Notice } = require('obsidian');

const LANG = 'realtable';
const MIN_W = 50;
const MIN_H = 28;
const SAVE_DELAY = 3000;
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

// Group 1: everything before the fence (indentation, quote marks, a list marker).
const OPEN = /^((?:[ \t]*>)*[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?)(\x60{3,}|~{3,})(.*)$/;

function findBlocks(lines) {
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(OPEN);
    if (!open) continue;
    const [, prefix, fence, info] = open;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].replace(/^[ \t>]*/, '').trimEnd();
      if (t.startsWith(fence) && t === fence[0].repeat(t.length)) {
        if (info.trim() !== LANG) { i = j; break; }
        const body = lines.slice(i + 1, j);
        const id = body.map((l) => l.match(/^[ \t>]*id:\s*(\S+)/)).find(Boolean);
        // The list marker appears only once; later lines get spaces of the same width.
        const indent = prefix.replace(/(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?$/, (s) => ' '.repeat(s.length));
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

/* ---------- inserting ---------- */

// Works out what to write when a table is inserted at (line, ch).
function buildInsert(lineText, ch, model) {
  const typed = lineText.slice(0, ch);
  const before = typed.trimEnd();
  const after = lineText.slice(ch).trim();
  const quote = (typed.match(/^(?:[ \t]*>[ ]?)*/) || [''])[0];
  const rest = typed.slice(quote.length);
  const list = rest.match(/^([ \t]*)((?:[-*+]|\d+[.)])(?:[ \t]+|$))(\[.\](?:[ \t]+|$))?(.*)$/);
  let head = [];
  let first;
  let indent;
  if (list) {
    const [, lead, rawMarker, task, typedText] = list;
    const text = typedText.trim();
    const marker = /\s$/.test(rawMarker) ? rawMarker : rawMarker + ' ';
    if (!text && !task) {
      first = quote + lead + marker;
      indent = quote + lead + ' '.repeat(marker.length);
    } else {
      head = [before];
      indent = quote + lead + (lead.includes(' ') ? ' '.repeat(marker.length) : '\t');
      first = indent;
    }
  } else {
    indent = quote + rest.match(/^[ \t]*/)[0];
    if (rest.trim()) head = [before];
    first = indent;
  }
  const lines = [
    ...head,
    first + '```' + LANG,
    ...serialize(model).split('\n').map((l) => indent + l),
    indent + '```',
    indent + after,
  ];
  return { text: lines.join('\n'), cursorLine: lines.length - 1, cursorCh: indent.length };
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
      if (!el.contains(e.relatedTarget)) this.scheduleSave(100);
    });
    this.plugin.tables.add(this);
    this.render();
    const want = this.plugin.pendingFocus;
    if (want && want.id === this.model.id && Date.now() < want.until) {
      window.setTimeout(() => {
        if (!el.isConnected) return;
        this.focusCell(want.row, want.col, want.caret);
        this.plugin.pendingFocus = null;
      }, 30);
    }
  }

  onunload() {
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
    cell.setAttribute('contenteditable', 'true');
    cell.setAttribute('tabindex', '0');
    this.showRendered(cell, r, c);

    cell.addEventListener('focus', () => {
      cell.dataset.editing = '1';
      cell.textContent = this.model.rows[r][c];
      this.setCaret(cell, cell.textContent.length);
      this.typed = false;
    });
    cell.addEventListener('blur', () => {
      delete cell.dataset.editing;
      this.showRendered(cell, r, c);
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
    cell.addEventListener('keydown', (e) => this.onKey(e, r, c));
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

  showRendered(cell, r, c) {
    const text = this.model.rows[r] ? this.model.rows[r][c] : '';
    cell.textContent = '';
    // Rendering is async; a child box means late output never lands in a cell being edited.
    if (text) MarkdownRenderer.render(this.plugin.app, text, cell.createDiv(), this.ctx.sourcePath, this);
  }

  readCell(cell) {
    // innerText adds one trailing newline for the browser's own placeholder break.
    return cell.innerText.replace(/\n$/, '');
  }

  setCaret(cell, offset) {
    const range = document.createRange();
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    let left = offset;
    let node = walker.nextNode();
    while (node && left > node.length) {
      left -= node.length;
      node = walker.nextNode();
    }
    if (node) range.setStart(node, left);
    else range.selectNodeContents(cell);
    range.collapse(!!node);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  getCaret(cell) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !cell.contains(sel.anchorNode)) return 0;
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.setEnd(sel.anchorNode, sel.anchorOffset);
    return range.toString().length;
  }

  insertText(cell, text) {
    document.execCommand('insertText', false, text);
  }

  focusCell(r, c, caret) {
    const row = this.cells[Math.max(0, Math.min(r, this.cells.length - 1))];
    const cell = row[Math.max(0, Math.min(c, row.length - 1))];
    cell.focus({ preventScroll: true });
    if (caret !== undefined) this.setCaret(cell, Math.min(caret, cell.textContent.length));
  }

  position() {
    for (let r = 0; r < this.cells.length; r++) {
      const c = this.cells[r].indexOf(document.activeElement);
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
    // Drop editing state first so a late blur cannot write into the new layout.
    if (this.containerEl.contains(document.activeElement)) document.activeElement.blur();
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

  showRecovery() {
    const prior = this.containerEl.querySelector('.real-table-recovery textarea');
    if (prior) { prior.value = this.tableMarkdown(); return; }
    const box = this.containerEl.createDiv({ cls: 'real-table-recovery' });
    box.createEl('p', { text: 'Table edits aren’t saved. Copy the table into a separate note before closing this one.' });
    const copy = box.createEl('button', { text: 'Copy table Markdown', attr: { type: 'button' } });
    const fallback = box.createEl('textarea', { attr: { readonly: '', 'aria-label': 'Unsaved table Markdown', rows: '5' } });
    fallback.value = this.tableMarkdown();
    copy.addEventListener('click', async () => {
      fallback.value = this.tableMarkdown();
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
    const recovery = this.saveError && this.containerEl.querySelector('.real-table-recovery textarea');
    if (recovery) recovery.value = this.tableMarkdown();
    this.scheduleSave(delay);
  }

  scheduleSave(delay) {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.flush(), delay);
  }

  async flush() {
    if (this.saving) {
      const ok = await this.saving;
      return ok && this.dirty ? this.flush() : ok;
    }
    this.saving = this.saveNow();
    try { return await this.saving; }
    finally { this.saving = null; }
  }

  async saveNow() {
    window.clearTimeout(this.timer);
    // Only real edits are written, so a hand-edited block is never overwritten.
    if (!this.dirty) return true;
    this.dirty = false;
    const text = serialize(this.model);
    // Saving redraws the block, so note where the cursor is to put it back.
    const at = this.containerEl.isConnected ? this.position() : null;
    if (at) {
      this.plugin.pendingFocus = { id: this.model.id, row: at.r, col: at.c, caret: this.getCaret(this.cells[at.r][at.c]), until: Date.now() + 2000 };
    }
    let ok = false;
    try {
      ok = await this.plugin.write(this.ctx, this.containerEl, this.originalId, this.baseline, text);
    } catch (error) {
      console.error('Real Table save failed:', error);
    }
    if (ok) {
      this.originalId = this.model.id;
      this.baseline = bodyKey(text);
      this.saveError = false;
      this.containerEl.querySelector('.real-table-recovery')?.remove();
    } else {
      this.dirty = true;
      if (this.plugin.pendingFocus?.id === this.model.id) this.plugin.pendingFocus = null;
      if (!this.saveError) new Notice('Real Table: edits are not saved. Copy them before closing or reloading this note.');
      this.saveError = true;
      if (this.containerEl.isConnected) this.showRecovery();
    }
    return ok;
  }

  leave() {
    const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
    if (document.activeElement) document.activeElement.blur();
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
    editor.replaceRange('', start, end);
    editor.setCursor(start);
    this.close();
    this.plugin.insertTable(editor);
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
  }

  insertTable(editor, rows) {
    const cursor = editor.getCursor();
    const model = normalize({ id: newId(), widths: [], heights: [], rows: rows || [['', '', ''], ['', '', ''], ['', '', '']] }, this.settings.columnWidth);
    const ins = buildInsert(editor.getLine(cursor.line), cursor.ch, model);
    this.pendingFocus = { id: model.id, row: 0, col: 0, until: Date.now() + 2000 };
    editor.replaceRange(ins.text, { line: cursor.line, ch: 0 }, { line: cursor.line, ch: editor.getLine(cursor.line).length });
    editor.setCursor({ line: cursor.line + ins.cursorLine, ch: ins.cursorCh });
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

  async write(ctx, el, originalId, baseline, text) {
    const path = ctx.sourcePath;
    const views = this.app.workspace.getLeavesOfType('markdown')
      .map((leaf) => leaf.view)
      .filter((view) => view.file?.path === path && view.getMode() === 'source');
    const owning = views.find((view) => view.containerEl?.contains(el));
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    // Use live editor content for source mode (also when a synced editor has
    // unsaved changes). Don't overwrite the vault behind an open editor.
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
    if (!file) return false;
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

module.exports.helpers = { parse, serialize, findBlocks, buildInsert };
