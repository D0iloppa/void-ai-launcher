'use strict';

// A blank row at the end of a soft-wrapped run must be erased on the outer terminal, not left showing its old text.
const test = require('node:test');
const assert = require('node:assert/strict');

let Terminal = null;
try { ({ Terminal } = require('@xterm/headless')); } catch {}
const { composite, ptyDims } = require('../lib/xtermFrame');

test('composite erases the blank last row of a wrapped run', { skip: !Terminal && '@xterm/headless not installed' }, async () => {
  const cols = 40, rows = 12;
  const d = ptyDims(cols, rows, 0, 0);
  const inner = new Terminal({ cols: d.ptycols, rows: d.ptyrows, allowProposedApi: true });
  const outer = new Terminal({ cols, rows, allowProposedApi: true });
  const write = (t, s) => new Promise(r => t.write(s, r));
  const paint = () => write(outer, composite(inner, cols, rows, 0, 0, 'x', ''));
  const text = () => Array.from({ length: rows }, (_, y) => outer.buffer.active.getLine(y).translateToString(true)).join('\n');

  await write(inner, '\x1b[4;1HGHOST');
  await paint();
  assert.match(text(), /GHOST/);
  // full row 3 auto-wraps into row 4, which ends up blank (what ConPTY emits when claude's input box shrinks)
  await write(inner, '\x1b[3;1H' + '-'.repeat(cols) + ' '.repeat(cols));
  await paint();
  assert.doesNotMatch(text(), /GHOST/);
  assert.match(text(), /-{40}/);
});
