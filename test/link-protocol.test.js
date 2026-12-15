'use strict';
const test = require('node:test');
const assert = require('node:assert');
const P = require('../lib/link/protocol');

function reader(opts = {}) {
  const frames = [], drops = [], fatals = [];
  const r = new P.FrameReader({ ...opts, onFrame: f => frames.push(f), onDrop: (k) => drops.push(k), onFatal: w => fatals.push(w) });
  return { r, frames, drops, fatals };
}
const line = o => P.encodeFrame(o);

test('framing: frames split at every byte boundary and merged in one chunk', () => {
  const data = line({ t: 'a', n: 1 }) + line({ t: 'b', s: '한글😀' }) + line({ t: 'c' });
  const buf = Buffer.from(data, 'utf8');
  const one = reader(); for (let i = 0; i < buf.length; i++) one.r.feed(buf.subarray(i, i + 1));
  assert.deepStrictEqual(one.frames.map(f => f.t), ['a', 'b', 'c']);
  assert.strictEqual(one.frames[1].s, '한글😀');
  const merged = reader(); merged.r.feed(buf);
  assert.deepStrictEqual(merged.frames.map(f => f.t), ['a', 'b', 'c']);
});

test('framing: wire is pure ASCII even for Korean/emoji (code-page safe)', () => {
  assert.match(line({ t: 'x', b: '안녕 😀' }), /^[\x20-\x7e]+\n$/);
});

test('framing: garbage lines are dropped and counted, never throw', () => {
  const x = reader({});
  x.r.feed('not json\n[1,2]\n{"no":"type"}\n{broken\n' + line({ t: 'ok' }) + '\n\n   \n');
  assert.deepStrictEqual(x.frames.map(f => f.t), ['ok']);
  assert.strictEqual(x.drops.filter(d => d === 'garbage').length, 4);
});

test('framing: endless garbage eventually becomes fatal', () => {
  const x = reader({});
  for (let i = 0; i < P.MAX_GARBAGE_LINES + 5; i++) x.r.feed('junk\n');
  assert.deepStrictEqual(x.fatals, ['garbage-limit']);
  x.r.feed(line({ t: 'late' })); // reader is dead afterwards
  assert.strictEqual(x.frames.length, 0);
});

test('framing: oversized frame is dropped without buffering it all; next frame still parses', () => {
  const x = reader({ maxFrame: 1024 });
  x.r.feed('{"t":"big","pad":"' + 'x'.repeat(5000)); // no newline yet: must not grow unbounded
  assert.ok(x.r.buf.length <= 1024 + 8);
  x.r.feed('x'.repeat(5000) + '"}\n' + line({ t: 'after' }));
  assert.deepStrictEqual(x.frames.map(f => f.t), ['after']);
  assert.ok(x.drops.includes('oversize'));
  // a complete-but-too-long line in a single chunk
  const y = reader({ maxFrame: 100 });
  y.r.feed(JSON.stringify({ t: 'big', pad: 'y'.repeat(500) }) + '\n' + line({ t: 'ok' }));
  assert.deepStrictEqual(y.frames.map(f => f.t), ['ok']);
  assert.throws(() => P.encodeFrame({ t: 'x', b: 'a'.repeat(P.MAX_FRAME) }), /too large/);
});

test('marker: banner/motd/boot noise before the start marker is ignored', () => {
  const x = reader({ requireMarker: true });
  x.r.feed('Welcome to Ubuntu\r\nLast login: Mon\r\n* motd *\n');
  x.r.feed(line({ t: 'early' })); // before the marker: noise, even though it looks like a frame
  x.r.feed('\n' + P.MARKER + '\n' + line({ t: 'hello' }));
  assert.deepStrictEqual(x.frames.map(f => f.t), ['hello']);
});

test('marker: banner text glued to the marker line, CRLF line endings, marker split across chunks', () => {
  const x = reader({ requireMarker: true });
  x.r.feed('banner without newline' + P.MARKER.slice(0, 6));
  x.r.feed(P.MARKER.slice(6) + '\r\n{"t":"hello"}\r\n');
  assert.deepStrictEqual(x.frames.map(f => f.t), ['hello']);
});

test('marker: a stream that never produces one fails after the noise cap', () => {
  const x = reader({ requireMarker: true });
  const chunk = 'x'.repeat(1000) + '\n';
  for (let i = 0; i < 400 && !x.fatals.length; i++) x.r.feed(chunk);
  assert.deepStrictEqual(x.fatals, ['no-marker']);
});

test('negotiate: highest common version, mismatch explained', () => {
  assert.deepStrictEqual(P.negotiate({ min: 1, max: 3 }, { min: 2, max: 5 }), { ok: true, proto: 3 });
  const bad = P.negotiate({ min: 1, max: 1 }, { min: 2, max: 3 });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.reason, /버전/);
  assert.strictEqual(P.parseProtoRange({ min: 3, max: 1 }), null);
  assert.strictEqual(P.parseProtoRange('x'), null);
});

test('sanitizeText: strips CSI/OSC/DCS/APC sequences, controls, C1 and bidi overrides', () => {
  const cases = [
    ['a\x1b[31mred\x1b[0mb', 'aredb'],
    ['a\x1b]0;evil title\x07b', 'ab'],
    ['a\x1b]52;c;SGVsbG8=\x1b\\b', 'ab'],
    ['a\x1bPq#0;2;0;0;0\x1b\\b', 'ab'],
    ['a\x1b_Gf=24;AAAA\x1b\\b', 'ab'],
    ['a\x9b31mb', 'ab'],
    ['a\x07\x08\x00b\x7f', 'ab'],
    ['x‮evil‬ y', 'xevil y'],
    ['한글\x1b[2J\x1b[Hok', '한글ok'],
    ['tail\x1b', 'tail'],
    ['keep\nnewlines\tand tabs', 'keep\nnewlines\tand tabs'],
  ];
  for (const [inp, want] of cases) assert.strictEqual(P.sanitizeText(inp), want, JSON.stringify(inp));
  assert.strictEqual(P.sanitizeText('x'.repeat(10000)).length, P.MAX_BODY);
  assert.strictEqual(P.sanitizeLabel('a\nb\x1b[1mc'), 'a bc');
});

test('cleanInstances: bounds, shape and escapes', () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ id: 'h-' + i, label: 'x' }));
  assert.strictEqual(P.cleanInstances(many).length, P.MAX_INSTANCES);
  const [i] = P.cleanInstances([{ id: 'h-1', label: 'L\x1b[31m', tool: 'claude', session: 's', cwd: 'proj', secret: 'nope' }, { id: '../etc' }, null, 5]);
  assert.deepStrictEqual(i, { id: 'h-1', label: 'L', tool: 'claude', session: 's', cwd: 'proj' });
  assert.deepStrictEqual(P.cleanInstances('nope'), []);
});
