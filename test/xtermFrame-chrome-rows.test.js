'use strict';

// Chrome rows (title bar, status bar) must never exceed the terminal width: an
// overflowing last row autowraps, scrolls the whole frame up one line, and every
// mouse row then lands one row off. pty e2e with deliberately over-long cwd/label
// (Korean path, emoji title), plus a mouse check: drag at outer row R highlights R.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pty = null, Terminal = null;
try { pty = require('node-pty'); ({ Terminal } = require('@xterm/headless')); } catch {}
const skip = !pty && 'node-pty / @xterm/headless not installed';
// Windows ConPTY drops the child's mouse DECSET, so child-owned mouse routing can't be observed (claude uses wrapper-owned selection there).
const skipChild = skip || (process.platform === 'win32' && 'child-owned mouse is unobservable under ConPTY');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const FIX = path.join(__dirname, '..', 'test-fixtures');
const WIDE = /[\u{1f300}-\u{1faff}\u2705\u274c\u2728\u26a1]/u;

// Outer terminal that, like real ones, draws emoji 2 cells wide (headless defaults to 1).
function outerTerminal(cols, rows) {
  const t = new Terminal({ cols, rows, allowProposedApi: true });
  const v6 = t._core.unicodeService._providers['6'];
  const w = cp => (WIDE.test(String.fromCodePoint(cp)) ? 2 : v6.wcwidth(cp));
  t.unicode.register({ version: 'emoji2', wcwidth: w, charProperties: cp => w(cp) << 1 });
  t.unicode.activeVersion = 'emoji2';
  return t;
}

async function session({ cols, rows = 24, vpad, wm }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'void-chrome-'));
  const cwd = path.join(base, '한글디렉터리', '아주아주아주긴경로이름', 'project-with-a-very-long-name');
  fs.mkdirSync(cwd, { recursive: true });
  const p = pty.spawn(process.execPath, [path.join(FIX, 'xterm-run.js'), process.execPath, path.join(FIX, 'mouse-stub.js')], {
    cwd, cols, rows,
    env: { ...process.env, VPAD: String(vpad), FORCE_WM: wm ? '1' : '0', LABEL: '✳ 👾🚀 매우매우 긴 세션 라벨 '.repeat(4) },
  });
  const outer = outerTerminal(cols, rows);
  let raw = '';
  p.onData(d => { raw += d; outer.write(d); });
  await sleep(1500);
  const line = y => outer.buffer.active.getLine(y).translateToString(true);
  const api = {
    p, outer, raw: () => raw, line,
    send: async s => { p.write(s); await sleep(130); },
    inverseRows() {
      const o = [];
      for (let y = 0; y < outer.rows; y++) {
        const l = outer.buffer.active.getLine(y);
        for (let x = 0; x < outer.cols; x++) if (l.getCell(x).isInverse()) { o.push(y + 1); break; }
      }
      return o;
    },
    // frame in place: title on row 1, ROW n on topM+n-1, clock on the last row
    assertFrame(msg) {
      const topM = 3 - 1 + vpad; // 2 + vpad
      assert.match(line(0), /^ Wrapper >_/, `${msg}: title row 1`);
      assert.match(line(outer.rows - 1), /\d\d:\d\d:\d\d/, `${msg}: status row last`);
      for (const n of [1, 2, 5]) assert.ok(line(topM + n - 2).startsWith(`ROW ${n}`), `${msg}: ROW ${n} at outer row ${topM + n - 1} (got "${line(topM + n - 2)}")`);
      assert.equal(outer.buffer.active.baseY, 0, `${msg}: no scrollback`);
    },
    async dragCheck(msg, R) {
      const before = api.inverseRows(); // the stub keeps earlier highlights
      await api.send(`\x1b[<0;2;${R}M`);
      await api.send(`\x1b[<32;6;${R}M`);
      assert.deepEqual(api.inverseRows().filter(r => !before.includes(r)), [R], `${msg}: highlight on outer row ${R} while dragging`);
      await api.send(`\x1b[<0;6;${R}m`);
    },
    close: async () => { p.write('q'); await sleep(200); try { p.kill(); } catch {} },
  };
  return api;
}

const MATRIX = [];
for (const cols of [80, 30]) for (const vpad of [0, 1]) for (const wm of [false, true]) MATRIX.push({ cols, vpad, wm });

for (const c of MATRIX) {
  test(`chrome fits and drag row == pointer row: cols ${c.cols}, vpad ${c.vpad}, ${c.wm ? 'wrapper selection' : 'child-owned mouse'}`, { skip: c.wm ? skip : skipChild }, async () => {
    const s = await session(c);
    try {
      s.assertFrame('initial');
      const topM = 2 + c.vpad;
      await s.dragCheck('initial', topM + 3);
      if (c.wm) { // copy flash is on screen now: frame must still be intact
        await sleep(100);
        s.assertFrame('with copy flash');
        assert.match(s.raw(), /\x1b\]52;c;/);
      }
      await s.dragCheck('second', topM + 6);
      // resize, then the same invariants at the new size
      const cols2 = c.cols === 80 ? 56 : 24;
      s.p.resize(cols2, 20);
      s.outer.resize(cols2, 20);
      await sleep(700);
      s.assertFrame('after resize');
      await s.dragCheck('after resize', topM + 2);
    } finally { await s.close(); }
  });
}
