'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mc = require('../lib/mouseCopy');

let Terminal = null;
try { ({ Terminal } = require('@xterm/headless')); } catch {}
const needTerm = { skip: !Terminal && '@xterm/headless not installed' };

const ev = (b, x, y, final = 'M') => ({ b, x, y, final });
// vpad 1 → topM 3; vpad 3 → topM 5. leftM is always 1.
const geom = (vpad, cols = 80, rows = 20) => ({ topM: 2 + vpad, leftM: 1, cols, rows });
const feed = (term, s) => new Promise(r => term.write(s, r));

test('mapToChild subtracts the frame offset (vpad 1 and 3)', () => {
  for (const vpad of [0, 1, 3]) {
    const st = { down: 0, ignore: false };
    const m = mc.mapToChild(ev(0, 5, 10), st, geom(vpad));
    assert.deepEqual([m.x, m.y], [5, 10 - (2 + vpad) + 1], `vpad ${vpad}`);
  }
});

test('mapToChild: press on title/padding/status rows never reaches the child, nor its drag/release', () => {
  const st = { down: 0, ignore: false };
  const g = geom(1);
  assert.equal(mc.mapToChild(ev(0, 5, 1), st, g), null);        // title bar
  assert.equal(mc.mapToChild(ev(0, 5, 2), st, g), null);        // top padding
  assert.equal(mc.mapToChild(ev(32, 5, 8), st, g), null);       // drag of a dropped press
  assert.equal(mc.mapToChild(ev(0, 5, 8, 'm'), st, g), null);   // its release
  assert.equal(mc.mapToChild(ev(0, 5, 23), st, g), null);       // bottom padding (rows 3..22 are content)
  assert.equal(mc.mapToChild(ev(0, 5, 24), st, g), null);       // status bar
  assert.deepEqual(mc.mapToChild(ev(0, 5, 3), st, g), ev(0, 5, 1)); // first content row
  assert.deepEqual(mc.mapToChild(ev(0, 5, 22), { down: 0 }, g), ev(0, 5, 20)); // last content row
});

test('mapToChild: a drag that leaves the content clamps; release is always delivered', () => {
  const st = { down: 0, ignore: false };
  const g = geom(1);
  assert.deepEqual(mc.mapToChild(ev(0, 40, 10), st, g), ev(0, 40, 8));
  assert.deepEqual(mc.mapToChild(ev(32, 40, 1), st, g), ev(32, 40, 1));    // above content → row 1
  assert.deepEqual(mc.mapToChild(ev(32, 200, 24), st, g), ev(32, 80, 20)); // right/below → corner
  assert.deepEqual(mc.mapToChild(ev(0, 1, 24, 'm'), st, g), ev(0, 1, 20, 'm'));
  assert.equal(st.down, 0);
  // a stray release afterwards (no press seen) is not invented
  assert.equal(mc.mapToChild(ev(0, 1, 5, 'm'), st, g), null);
});

test('mapToChild: bare motion (1003) only inside content', () => {
  const st = { down: 0, ignore: false };
  assert.equal(mc.mapToChild(ev(35, 5, 1), st, geom(1)), null);
  assert.deepEqual(mc.mapToChild(ev(35, 5, 3), st, geom(1)), ev(35, 5, 1));
});

test('rewriteMouse rewrites complete reports and holds a split one', () => {
  const r1 = mc.rewriteMouse('a\x1b[<0;5;10Mb', e => `[${e.x},${e.y}]`);
  assert.deepEqual(r1, { out: 'a[5,10]b', pending: '' });
  for (const cut of ['\x1b', '\x1b[', '\x1b[<', '\x1b[<0;5', '\x1b[<0;5;1']) {
    const r = mc.rewriteMouse('k' + cut, () => 'X');
    assert.deepEqual(r, { out: 'k', pending: cut }, JSON.stringify(cut));
    const r2 = mc.rewriteMouse(r.pending + '0;5;10M', e => `[${e.y}]`.replace('[10]', '[10]'));
    assert.equal(r2.pending, '');
  }
  const whole = mc.rewriteMouse('\x1b[<0;5;1' + '0M', e => `[${e.y}]`);
  assert.equal(whole.out, '[10]');
  assert.equal(mc.rewriteMouse('\x1b[A', () => 'X').out, '\x1b[A'); // other CSI untouched
});

test('encodeMouse: sgr / urxvt / x10; pixel and out-of-range are refused', () => {
  const press = ev(0, 12, 7);
  assert.equal(mc.encodeMouse(press, 'sgr'), '\x1b[<0;12;7M');
  assert.equal(mc.encodeMouse(ev(0, 12, 7, 'm'), 'sgr'), '\x1b[<0;12;7m');
  assert.equal(mc.encodeMouse(press, 'urxvt'), '\x1b[32;12;7M');
  assert.equal(mc.encodeMouse(ev(0, 12, 7, 'm'), 'urxvt'), '\x1b[35;12;7M'); // release = button 3
  assert.equal(mc.encodeMouse(press, 'x10'), '\x1b[M' + String.fromCharCode(32, 44, 39));
  assert.equal(mc.encodeMouse(ev(0, 12, 7, 'm'), 'x10'), '\x1b[M' + String.fromCharCode(35, 44, 39));
  assert.equal(mc.encodeMouse(ev(0, 120, 7), 'x10'), '');
  assert.equal(mc.encodeMouse(press, 'pixel'), '');
});

test('trackModes picks the negotiated encoding', () => {
  const st = mc.newModeState();
  assert.equal(mc.encodingOf(st), 'x10');
  mc.trackModes(st, [1015], true);
  assert.equal(mc.encodingOf(st), 'urxvt');
  mc.trackModes(st, [1002, 1006], true);
  assert.equal(mc.encodingOf(st), 'sgr');
  mc.trackModes(st, [1016], true);
  assert.equal(mc.encodingOf(st), 'pixel');
  mc.trackModes(st, [1016, 1006], false);
  assert.equal(mc.encodingOf(st), 'urxvt');
});

const b64 = s => Buffer.from(s).toString('base64');

test('OSC 52 tap: BEL and ST terminators, selection forms', () => {
  const tap = mc.createOsc52Tap();
  assert.deepEqual(tap.push(`x\x1b]52;c;${b64('hello')}\x07y`), [b64('hello')]);
  assert.deepEqual(tap.push(`\x1b]52;c;${b64('st')}\x1b\\`), [b64('st')]);
  assert.deepEqual(tap.push(`\x1b]52;;${b64('empty-sel')}\x07`), [b64('empty-sel')]);
  assert.deepEqual(tap.push(`\x1b]52;pc;${b64('two')}\x07\x1b]52;c;${b64('three')}\x07`), [b64('two'), b64('three')]);
});

test('OSC 52 tap: sequence split at every possible byte boundary', () => {
  const full = `ab\x1b]52;c;${b64('split me ✓')}\x1b\\cd`;
  for (let cut = 1; cut < full.length; cut++) {
    const tap = mc.createOsc52Tap();
    const got = [...tap.push(full.slice(0, cut)), ...tap.push(full.slice(cut))];
    assert.deepEqual(got, [b64('split me ✓')], `cut at ${cut}`);
  }
});

test('OSC 52 tap: queries, clears and garbage are never relayed', () => {
  const tap = mc.createOsc52Tap();
  assert.deepEqual(tap.push('\x1b]52;c;?\x07'), []);
  assert.deepEqual(tap.push('\x1b]52;c;?\x1b\\'), []);
  assert.deepEqual(tap.push('\x1b]52;c;\x07'), []);
  assert.deepEqual(tap.push('\x1b]52;c;not base64!!\x07'), []);
  assert.deepEqual(tap.push('\x1b]52;c;QUJD\x1b[31mmore\x07'), []);       // ESC mid-payload aborts
  assert.deepEqual(tap.push('\x1b]0;title\x07\x1b]52x'), []);
  assert.deepEqual(tap.push(`\x1b]52;c;${b64('ok')}\x07`), [b64('ok')]);   // still healthy afterwards
});

test('OSC 52 tap: oversize payload is dropped, even when streamed in chunks, and recovers', () => {
  const tap = mc.createOsc52Tap({ maxB64: 100 });
  const big = 'A'.repeat(400);
  assert.deepEqual(tap.push(`\x1b]52;c;${big}\x07`), []);
  assert.deepEqual(tap.push(`\x1b]52;c;${big.slice(0, 150)}`), []);
  assert.deepEqual(tap.push(`${big.slice(150)}\x07`), []);
  assert.deepEqual(tap.push(`\x1b]52;c;${b64('after')}\x07`), [b64('after')]);
});

// ── selection ─────────────────────────────────────────────
test('selectionText: multi-line, trailing padding trimmed, order-independent', needTerm, async () => {
  const t = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
  await feed(t, 'first line\r\nsecond\r\nthird');
  const b = t.buffer.active;
  const a = { line: 0, col: 6 }, z = { line: 2, col: 2 };
  assert.equal(mc.selectionText(b, a, z, 20), 'line\nsecond\nthi');
  assert.equal(mc.selectionText(b, z, a, 20), 'line\nsecond\nthi');
  assert.equal(mc.selectionText(b, { line: 1, col: 0 }, { line: 1, col: 19 }, 20), 'second'); // past the end
  assert.equal(mc.selectionText(b, { line: 0, col: 0 }, { line: 0, col: 4 }, 20), 'first');
});

test('selectionText: soft-wrapped rows join without a newline; hard breaks keep it', needTerm, async () => {
  const t = new Terminal({ cols: 10, rows: 6, allowProposedApi: true });
  await feed(t, 'abcdefghijKLMNOPQRSTuvw\r\nnext');
  const b = t.buffer.active;
  assert.equal(b.getLine(1).isWrapped, true);
  assert.equal(mc.selectionText(b, { line: 0, col: 0 }, { line: 3, col: 3 }, 10), 'abcdefghijKLMNOPQRSTuvw\nnext');
  assert.equal(mc.selectionText(b, { line: 0, col: 8 }, { line: 1, col: 1 }, 10), 'ijKL');
});

test('selectionText: Korean (double-width) and emoji are never cut in half', needTerm, async () => {
  const t = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  // 한(0,1) 글(2,3) a(4) b(5) then an emoji and "cd". @xterm/headless without the
  // unicode11 addon measures the emoji as ONE cell, so it is never a split pair here.
  await feed(t, '한글ab😀cd');
  const b = t.buffer.active;
  assert.equal(mc.selectionText(b, { line: 0, col: 1 }, { line: 0, col: 2 }, 20), '한글');   // starts on a trailing cell
  assert.equal(mc.selectionText(b, { line: 0, col: 0 }, { line: 0, col: 0 }, 20), '한');     // ends on a lead cell
  assert.equal(mc.selectionText(b, { line: 0, col: 3 }, { line: 0, col: 3 }, 20), '글');     // only the trailing cell
  assert.equal(mc.selectionText(b, { line: 0, col: 5 }, { line: 0, col: 6 }, 20), 'b😀');
  assert.equal(mc.selectionText(b, { line: 0, col: 6 }, { line: 0, col: 7 }, 20), '😀c');
  assert.deepEqual(mc.selectionSpan(b, { line: 0, col: 1 }, { line: 0, col: 2 }, 0, 20), [0, 4]);
});

test('selectionText: reaches into scrollback by absolute line', needTerm, async () => {
  const t = new Terminal({ cols: 12, rows: 3, scrollback: 50, allowProposedApi: true });
  let s = '';
  for (let i = 0; i < 20; i++) s += `line${i}\r\n`;
  await feed(t, s);
  const b = t.buffer.active;
  assert.ok(b.viewportY > 5);
  assert.equal(mc.selectionText(b, { line: 2, col: 0 }, { line: 4, col: 5 }, 12), 'line2\nline3\nline4');
  // a marker keeps pointing at the same text while more output scrolls
  const m = t.registerMarker(-(b.baseY + b.cursorY - 2));
  assert.equal(m.line, 2);
  await feed(t, 'more\r\nmore\r\n');
  assert.equal(m.line, 2);
  assert.equal(mc.selectionText(t.buffer.active, { line: m.line, col: 0 }, { line: m.line, col: 4 }, 12), 'line2');
});
