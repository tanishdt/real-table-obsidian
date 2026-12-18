# Real Table

Real Table is an Obsidian plugin for editable, resizable tables, including tables nested inside bullet points.

## Features

- Resize columns and rows by dragging their edges.
- Edit cells directly, with Markdown rendering when not editing.
- Insert tables inside lists, including bullet points.
- Convert existing Markdown tables using the command palette.
- Add, delete, and navigate rows and columns with keyboard shortcuts.
- Adjust the default column width in plugin settings.

## Installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/tanishdt/real-table-obsidian/releases/latest).
2. Create a `real-table` directory inside your vault's `.obsidian/plugins/` folder and copy the three files into it.
3. Restart Obsidian or reload the community plugin list, then enable Real Table.

Requires Obsidian 1.5.0 or later.

## Usage

Type `/real table` in a note or an editable Canvas text card and select the suggestion, or run **Real Table: Insert table** from the command palette. To convert a Markdown table, place the cursor inside it and run **Real Table: Convert Markdown table at cursor**.

To turn a nested bullet into a table, type `/real table` on that bullet. The table stays at that bullet's level; sibling bullets, child bullets, and the rest of the note or card are left alone. If the bullet already has text or a checkbox, it keeps it and the table appears underneath it in the same item. Both tabs and spaces are supported.

You can keep typing through autosave. In Canvas, the editor appears directly over the cell and stays open if the card refreshes or switches to its rendered view. Use **Shift+Enter** for a new line within a cell, or click outside to finish without the table taking focus back.

| Shortcut | Action |
| --- | --- |
| Tab / Shift+Tab | Move between cells |
| Enter | Move down (adds a row at the bottom) |
| Shift+Enter | Insert a line break in a cell |
| Alt+Left / Right | Insert a column |
| Alt+Up / Down | Insert a row |
| Alt+Backspace | Delete current row |
| Alt+Shift+Backspace | Delete current column |
| Ctrl/Cmd+Z | Undo |
| Ctrl/Cmd+Shift+Z or Ctrl/Cmd+Y | Redo |
| Escape or Ctrl/Cmd+Enter | Leave the table |

Tables are stored in `realtable` code blocks in the owning Markdown note or Canvas text card. Cell edits autosave while you type, including a single character. Clicking outside the table flushes pending changes; you do not need a separate Save button. If Canvas is still editing the card, Real Table writes to its live editor rather than modifying the Canvas file behind it. Pasting a ready-made `realtable` block and then editing it uses the same autosave. Since 1.0.3, this also works when Obsidian places the card editor inside its own frame. If another editor actually changes the same block before autosave can update it, Real Table keeps the existing source intact and shows **Copy table Markdown** for the unsaved edit. Keep a backup before converting large or important tables.

If Real Table can’t safely find the original block or detects conflicting changes, it leaves the source unchanged and offers **Copy table Markdown**. Paste the copy into a separate note before closing the edited one. A failed save from an older plugin version is not recovered by updating.

## Author

[Tanish Vijay](https://tanish.digital) · [GitHub](https://github.com/tanishdt)
