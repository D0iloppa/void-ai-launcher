'use strict';

// End-to-end: runXtermWrapped inside a real pty (node-pty) with an @xterm/headless
// "outer terminal" watching what it paints, around test-fixtures/mouse-stub.js.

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

async function session({ vpad = 1, wrapperMouse = false, asClaude = false }) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'void-mouse-')), 'stub.log');
  const stub = path.join(FIX, 'mouse-stub.js');
  let child = [process.execPath, stub];
  const env = { ...process.env };
  if (asClaude) { // the wrapper picks its mouse profile by command name
    const dir = path.dirname(log);
    fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${stub}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'claude.cmd'), `@"${process.execPath}" "${stub}"\r\n`);
    child = ['claude'];
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH'); // 'Path' on Windows; a second 'PATH' key would lose
    env[key] = dir + path.delimiter + env[key];
  }
  const p = pty.spawn(process.execPath, [path.join(FIX, 'xterm-run.js'), ...child], {
    cwd: os.tmpdir(), cols: 80, rows: 24,
    env: { ...env, MOUSE_STUB_LOG: log, VPAD: String(vpad), FORCE_WM: wrapperMouse ? '1' : '0' },
  });
  const outer = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  let raw = '';
  p.onData(d => { raw += d; outer.write(d); });
  await sleep(1500);
  const inverseRows = () => {
    const b = outer.buffer.active, o = [];
    for (let y = 0; y < 24; y++) {
      const l = b.getLine(y);
      for (let x = 0; x < 80; x++) if (l.getCell(x).isInverse()) { o.push(`${y + 1}:${l.translateToString(true).trim()}`); break; }
    }
    return o;
  };
  return {
    p, raw: () => raw, inverseRows,
    send: async s => { p.write(s); await sleep(150); },
    childLog: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''),
    close: async () => { p.write('q'); await sleep(200); try { p.kill(); } catch {} },
  };
}
const osc52 = raw => [...raw.matchAll(/\x1b\]52;c;([^\x07\x1b]*)\x07/g)].map(m => Buffer.from(m[1], 'base64').toString());

test('child-owned mouse (claude/default): reports arrive in the child\'s own coordinates', { skip: skipChild }, async () => {
  for (const vpad of [1, 3]) {
    const s = await session({ vpad });
    try {
    const topM = 2 + vpad;
    const y = topM + 4; // content row 5
    await s.send(`\x1b[<0;5;${y}M`);
    s.p.write('\x1b[<32;9;');            // a drag report split across stdin chunks
    await sleep(5);
    s.p.write(`${y + 2}M`);
    await sleep(150);
    await s.send('\x1b[<0;5;1M');        // title bar press: must not reach the child
    await s.send(`\x1b[<0;9;${y + 2}m`);
    const log = s.childLog();
    assert.match(log, /size 80x\d+/);
    assert.ok(log.includes('"\\u001b[<0;5;5M"'), log);
    assert.ok(log.includes('"\\u001b[<32;9;7M"'), log);
    assert.ok(log.includes('"\\u001b[<0;9;7m"'), log);
    assert.ok(!log.includes(';5;1M'), log);
    // the row the child highlights is exactly the row under the pointer
    assert.deepEqual(s.inverseRows().filter(r => r.includes('HIT')), [`${y}:ROW 5 HIT`, `${y + 2}:ROW 7 HIT`]);
    assert.ok(/\x1b\[\?1006h/.test(s.raw()));
    } finally { await s.close(); }
  }
});

test('child OSC 52 writes reach the outer terminal; queries never do', { skip }, async () => {
  const s = await session({});
  try {
    await s.send('c');
    await s.send('Q');
    assert.deepEqual(osc52(s.raw()), ['from child']);
    assert.ok(!/\x1b\]52;c;\?/.test(s.raw()));
  } finally { await s.close(); }
});

test('wrapper-owned selection (codex/agy): drag highlights and copies via OSC 52, click copies nothing', { skip }, async () => {
  const s = await session({ wrapperMouse: true });
  try {
    await s.send('\x1b[<0;5;5M');          // plain click
    await s.send('\x1b[<0;5;5m');
    assert.deepEqual(osc52(s.raw()), []);
    await s.send('\x1b[<0;5;4M');          // content row 2 (outer row 4), col 5
    await s.send('\x1b[<32;12;6M');
    assert.ok(s.inverseRows().length >= 2, 'highlight while dragging');
    await s.send('\x1b[<0;12;6m');
    assert.deepEqual(osc52(s.raw()), ['2\nROW 3\nROW 4']);
    assert.equal(s.childLog().split('\n').filter(l => l.startsWith('"')).length, 0, 'child sees no mouse input');
    await s.send('\x1b[<0;5;1M');          // press on the title bar selects nothing
    await s.send('\x1b[<0;9;6m');
    assert.deepEqual(osc52(s.raw()).length, 1);
  } finally { await s.close(); }
});

test('wheel over a full-screen claude with wrapper-owned mouse (Windows) pages claude; codex/agy get nothing', { skip }, async () => {
  for (const asClaude of [true, false]) {
    const s = await session({ wrapperMouse: true, asClaude });
    try {
      await s.send('\x1b[<64;5;5M');
      await s.send('\x1b[<65;5;5M');
      const keys = s.childLog().split('\n').filter(l => l.startsWith('"'));
      // the request must really reach the outer terminal, and be undone on exit (ConPTY drops it outside raw mode)
      assert.ok(s.raw().includes('\x1b[?1002h') && s.raw().includes('\x1b[?1006h'), 'mouse on reaches the terminal');
      s.p.write('q'); await sleep(2500); // ConPTY reports the child's exit ~1s late
      assert.ok(s.raw().includes('\x1b[?1002l'), 'mouse off reaches the terminal');
      assert.deepEqual(keys, asClaude ? ['"\\u001b[5~"', '"\\u001b[6~"'] : []);
    } finally { await s.close(); }
  }
});
