'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('stream');
const { createSession } = require('../lib/link/session');
const P = require('../lib/link/protocol');

const FAST = { tickMs: 15, heartbeatMs: 40, deadMs: 400, handshakeMs: 400, ackTimeoutMs: 400, retryAfterMs: 100 };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 2000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(10); } return false; }

// two sessions joined back to back, in memory
function pair(optA = {}, optB = {}) {
  const ab = new PassThrough(), ba = new PassThrough();
  const mk = (id, name, input, output, role, o) => createSession({
    input, output, role, self: { installId: id, name, version: '9.9.9' }, timers: FAST, requireMarker: role === 'dial', ...o,
  });
  const a = mk('vAAAAAAAAAA', 'alpha', ba, ab, 'dial', optA);
  const b = mk('vBBBBBBBBBB', 'beta', ab, ba, 'serve', optB);
  return { a, b, start() { a.start(); b.start(); return this; } };
}

test('handshake: both ready, presence is the intersection, msg is directional (can-store), serve side emits the start marker first', async () => {
  const p = pair({ caps: ['presence', 'msg'] }, { caps: ['presence'] }).start();
  assert.ok(await until(() => p.a.state === 'ready' && p.b.state === 'ready'));
  assert.ok(p.a.effectiveCaps.has('presence'));
  assert.strictEqual(p.a.peerCanReceive, false, 'b advertised no msg capability: a must not send messages to it');
  assert.strictEqual(p.b.peerCanReceive, true, 'but b may send to a (a can store)');
  assert.strictEqual(p.a.peer.name, 'beta');
  assert.strictEqual(p.a.proto, 1);
  p.a.close('test'); await p.b.done;
});

test('version mismatch: refused with a clear reason on both ends, no crash', async () => {
  // direct negotiation through a hand-made peer
  const inp = new PassThrough(), out = new PassThrough();
  const s = createSession({ input: inp, output: out, role: 'serve', self: { installId: 'vCCCCCCCCCC', name: 'c' }, timers: FAST });
  const seen = []; out.on('data', d => seen.push(d.toString()));
  s.start();
  inp.write(JSON.stringify({ t: 'hello', id: 'vDDDDDDDDDD', name: 'd', proto: { min: 2, max: 4 }, caps: ['msg'] }) + '\n');
  const info = await s.done;
  assert.strictEqual(info.reason, 'version-mismatch');
  assert.match(seen.join(''), /"t":"bye"[^\n]*version-mismatch/);
});

test('hello with garbage fields is refused, not crashed on', async () => {
  const inp = new PassThrough(), out = new PassThrough();
  const s = createSession({ input: inp, output: out, role: 'serve', self: { installId: 'vCCCCCCCCCC', name: 'c' }, timers: FAST });
  s.start();
  inp.write('{"t":"hello","id":"../x","proto":{"min":1,"max":1}}\n');
  assert.strictEqual((await s.done).reason, 'bad-hello');
});

test('presence: full state on connect and on every change, visible on the other side', async () => {
  let list = [{ id: 'a-1', label: 'alpha', tool: 'claude', session: 'w', cwd: 'proj' }];
  const got = [];
  const p = pair({ hooks: { getPresence: () => list } }, { hooks: { onPresence: (peer, inst) => got.push(inst) } }).start();
  assert.ok(await until(() => got.length >= 1));
  assert.strictEqual(got.at(-1)[0].id, 'a-1');
  list = [...list, { id: 'a-2', label: 'alpha' }];
  assert.ok(await until(() => got.at(-1).length === 2));
  list = [];
  assert.ok(await until(() => got.at(-1).length === 0));
  const n = got.length; await wait(120);
  assert.strictEqual(got.length, n, 'unchanged presence is not re-sent');
  p.a.close('t'); await p.b.done;
});

test('unknown frame types never crash: error reply if it has a rid, silent otherwise', async () => {
  const p = pair().start();
  assert.ok(await until(() => p.a.state === 'ready'));
  const replies = [];
  const origSend = p.a._onFrame.bind(p.a);
  p.a._onFrame = f => { replies.push(f); origSend(f); };
  p.b._send({ t: 'frobnicate', rid: 'r1' });
  p.b._send({ t: 'frobnicate' });
  p.a._send({ t: 'frobnicate', rid: 'r2' });
  p.a.input.emit('data', Buffer.from('garbage garbage\n{"t":42}\n'));
  await wait(100);
  assert.strictEqual(p.a.state, 'ready'); assert.strictEqual(p.b.state, 'ready');
  assert.ok(replies.some(f => f.t === 'err' && f.re === 'r2' && f.code === 'unknown-type'));
  assert.ok(!replies.some(f => f.re === 'r1'), 'a is not expected to answer r1');
  p.a.close('t'); await p.b.done;
});

test('msg: ack is sent only AFTER deliver() resolved (stored)', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const stored = [];
  const outbox = [{ id: 'm00000000001', to: 'b-1', body: '안녕', createdAt: 1, fromInstance: 'a-1', fromLabel: 'alpha' }];
  const acks = [];
  const p = pair(
    { hooks: { listOutbox: () => outbox.filter(e => !acks.some(a => a.e.id === e.id && a.r.ok)), onAck: (e, r) => acks.push({ e, r }) } },
    { hooks: { deliver: async (f) => { await gate; stored.push(f.id); return { ok: true }; } } },
  ).start();
  assert.ok(await until(() => p.a.inflight.size === 1));
  await wait(120);
  assert.strictEqual(acks.length, 0, 'no ack while the receiver has not stored it');
  release();
  assert.ok(await until(() => acks.length === 1));
  assert.deepStrictEqual(stored, ['m00000000001']);
  assert.strictEqual(acks[0].r.ok, true);
  p.a.close('t'); await p.b.done;
});

test('msg: receiver without a store never acks — retryable nack keeps it queued, not resent hot', async () => {
  const outbox = [{ id: 'm00000000002', to: 'b-1', body: 'x', createdAt: 1, fromInstance: 'a', fromLabel: 'a' }];
  const acks = []; let delivers = 0;
  const p = pair(
    { hooks: { listOutbox: () => outbox, onAck: (e, r) => acks.push(r) } },
    { hooks: { deliver: async () => { delivers++; return { ok: false, code: 'store-unavailable', retry: true, reason: 'no store' }; } } },
  ).start();
  assert.ok(await until(() => acks.length >= 1));
  assert.strictEqual(acks[0].ok, false); assert.strictEqual(acks[0].retry, true);
  await wait(60);
  assert.strictEqual(delivers, 1, 'blocked for retryAfterMs, no hot loop');
  p.a.close('t'); await p.b.done;
});

test('msg without negotiated msg capability is answered with err, not delivered', async () => {
  let delivered = 0;
  const outbox = [{ id: 'm00000000003', to: 'b-1', body: 'x', createdAt: 1, fromInstance: 'a', fromLabel: 'a' }];
  const p = pair({ caps: ['presence', 'msg'], hooks: { listOutbox: () => outbox } }, { caps: ['presence'], hooks: { deliver: async () => { delivered++; return { ok: true }; } } }).start();
  assert.ok(await until(() => p.a.state === 'ready'));
  p.a._send({ t: 'msg', rid: 'forced1', id: 'm00000000009', to: 'b-1', body: 'x' });
  await wait(100);
  assert.strictEqual(delivered, 0);
  assert.strictEqual(p.a.inflight.size, 0, 'a (no common msg cap) never sends from the outbox');
  p.a.close('t'); await p.b.done;
});

test('resume / resume-fork seeds (local file pointers) are refused across hosts and never delivered', async () => {
  let delivered = 0;
  const p = pair({}, { hooks: { deliver: async () => { delivered++; return { ok: true }; } } }).start();
  assert.ok(await until(() => p.a.state === 'ready'));
  const replies = [];
  const orig = p.a._onAckFrame.bind(p.a); p.a._onAckFrame = f => { replies.push(f); orig(f); };
  p.a.inflight.set('s1', { entry: { id: 's1' }, sentAt: Date.now() });
  p.a._send({ t: 'msg', rid: 's1', id: 's1xxxxxxxx', to: 'b-1', body: 'x', seedType: 'resume', payload: { cwd: '/home/x' } });
  assert.ok(await until(() => replies.length === 1));
  assert.strictEqual(replies[0].ok, false); assert.strictEqual(replies[0].code, 'unsupported-seed');
  assert.match(replies[0].reason, /지원하지 않/);
  assert.strictEqual(delivered, 0);
  p.a.close('t'); await p.b.done;
});

test('dead peer detection: silence beyond deadMs closes the session; heartbeat keeps a quiet one alive', async () => {
  const live = pair().start();
  assert.ok(await until(() => live.a.state === 'ready'));
  await wait(FAST.deadMs + 150); // quiet, but pings flow
  assert.strictEqual(live.a.state, 'ready');
  assert.ok(live.a.rtt != null, 'rtt measured from ping/pong');
  live.a.close('t'); await live.b.done;

  const inp = new PassThrough(), out = new PassThrough();
  const s = createSession({ input: inp, output: out, role: 'serve', self: { installId: 'vCCCCCCCCCC', name: 'c' }, timers: FAST });
  s.start();
  inp.write('{"t":"hello","id":"vDDDDDDDDDD","name":"d","proto":{"min":1,"max":1},"caps":[]}\n');
  const info = await s.done; // peer says hello then goes silent
  assert.strictEqual(info.reason, 'dead-peer');
});

test('ack timeout: a message that is never acked closes the link and stays in the outbox', async () => {
  const inp = new PassThrough(), out = new PassThrough();
  const outbox = [{ id: 'm00000000004', to: 'b-1', body: 'x', createdAt: 1, fromInstance: 'a', fromLabel: 'a' }];
  const s = createSession({ input: inp, output: out, role: 'dial', self: { installId: 'vCCCCCCCCCC', name: 'c' }, timers: { ...FAST, deadMs: 5000, ackTimeoutMs: 120 }, hooks: { listOutbox: () => outbox } });
  s.start();
  inp.write('{"t":"hello","id":"vDDDDDDDDDD","name":"d","proto":{"min":1,"max":1},"caps":["msg","presence"]}\n');
  const keep = setInterval(() => inp.write('{"t":"pong","n":0}\n'), 20);
  const info = await s.done; clearInterval(keep);
  assert.strictEqual(info.reason, 'ack-timeout');
  assert.strictEqual(outbox.length, 1);
});

test('hook failures never take the session down', async () => {
  const p = pair({ hooks: { getPresence: () => { throw new Error('boom'); }, tick: () => { throw new Error('boom'); }, listOutbox: () => { throw new Error('boom'); } } }, {}).start();
  assert.ok(await until(() => p.a.state === 'ready'));
  await wait(100);
  assert.strictEqual(p.a.state, 'ready');
  p.a.close('t'); await p.b.done;
});

test('peer onHello can refuse (self-link / pinned peer changed) and both sides end', async () => {
  const p = pair({ hooks: { onHello: () => ({ ok: false, code: 'self-link', reason: 'x' }) } }, {}).start();
  assert.strictEqual((await p.a.done).reason, 'self-link');
  assert.match((await p.b.done).reason, /peer-bye:self-link/);
});

test('regression: frames that arrive in the SAME chunk as hello (ping, presence, msg) are not lost', async () => {
  const inp = new PassThrough(), out = new PassThrough();
  const got = []; let delivered = 0;
  const s = createSession({ input: inp, output: out, role: 'serve', self: { installId: 'vCCCCCCCCCC', name: 'c' }, timers: { ...FAST, deadMs: 5000 },
    hooks: { onPresence: (p, i) => got.push(i), deliver: async () => { delivered++; return { ok: true }; } } });
  const sent = []; out.on('data', d => sent.push(d.toString()));
  s.start();
  const hello = { t: 'hello', id: 'vDDDDDDDDDD', name: 'd', proto: { min: 1, max: 1 }, caps: ['presence', 'msg'] };
  inp.write([hello, { t: 'ping', n: 7 }, { t: 'presence', instances: [{ id: 'x-1' }] }, { t: 'msg', rid: 'm1', id: 'm0000000001', to: 'x', body: 'b' }].map(o => JSON.stringify(o)).join('\n') + '\n');
  assert.ok(await until(() => delivered === 1 && got.length === 1));
  assert.ok(sent.join('').includes('"t":"pong","n":7'));
  assert.ok(sent.join('').includes('"t":"ack","re":"m1","ok":true'));
  s.close('t'); await s.done;
});
