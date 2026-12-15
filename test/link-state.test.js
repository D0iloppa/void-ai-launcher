'use strict';
const os = require('os'), fs = require('fs'), path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'void-link-state-'));
process.env.XDG_CONFIG_HOME = path.join(TMP, 'xdg');
process.env.VOID_MESSAGES_DB = path.join(TMP, 'msgs.db'); // never the repo-root / owner's DB
delete process.env.VOID_LINK_NAME;
const test = require('node:test');
const assert = require('node:assert');
const state = require('../lib/link/state');
const P = require('../lib/link/protocol');
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('install id: random, generated once, stable afterwards, lives under storageDir', () => {
  const a = state.identity(), b = state.identity();
  assert.match(a.installId, /^v[0-9a-f]{18}$/);
  assert.strictEqual(a.installId, b.installId);
  assert.ok(fs.existsSync(path.join(TMP, 'xdg', 'void-launcher', 'link', 'identity.json')));
  assert.ok(P.NAME_RE.test(a.name));
});

test('links: add/validate/update/remove roundtrip', () => {
  assert.deepStrictEqual(state.loadLinks(), []);
  state.saveLinks([{ name: 'main', target: 'mainpc', enabled: true }, { name: '../evil', target: 'x' }]);
  assert.deepStrictEqual(state.loadLinks().map(l => l.name), ['main'], 'invalid names are dropped on load');
  state.updateLink('main', { peerId: 'vPEER00000', peerName: 'M' });
  assert.strictEqual(state.findLink('main').peerId, 'vPEER00000');
  assert.ok(state.removeLink('main')); assert.ok(!state.removeLink('main'));
});

const PEER = 'vOUTBOXPEER';
const q = (body = 'hi') => state.enqueue(PEER, { to: 'x-1', body, fromInstance: 'a', fromLabel: 'a' });

test('outbox: bounded by count', () => {
  for (let i = 0; i < state.OUTBOX_MAX_COUNT; i++) q('m' + i);
  assert.throws(() => q('one too many'), /가득/);
  assert.strictEqual(state.listOutbox(PEER).length, state.OUTBOX_MAX_COUNT);
  fs.rmSync(path.join(state.linkDir(), 'outbox'), { recursive: true });
});

test('outbox: bounded by bytes, and per-message size / emptiness', () => {
  const big = 'x'.repeat(P.MAX_BODY);
  let n = 0;
  assert.throws(() => { for (;;) { q(big); n++; if (n > 500) throw new Error('never limited'); } }, /용량/);
  assert.ok(n >= 100 && n < 200);
  assert.throws(() => q('y'.repeat(P.MAX_BODY + 1)), /너무 깁니다/);
  assert.throws(() => q('   '), /빈 메시지/);
  fs.rmSync(path.join(state.linkDir(), 'outbox'), { recursive: true });
});

test('outbox: bounded by age — expired entries become failed records, not silently lost', () => {
  const e = q('old');
  const f = path.join(state.linkDir(), 'outbox', PEER, e.id + '.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8')); rec.createdAt = Date.now() - state.OUTBOX_MAX_AGE_MS - 1000;
  fs.writeFileSync(f, JSON.stringify(rec));
  const fresh = q('fresh'); // enqueue prunes
  assert.deepStrictEqual(state.listOutbox(PEER).map(x => x.id), [fresh.id]);
  const out = state.getOutcome(PEER, e.id);
  assert.strictEqual(out.state, 'failed'); assert.strictEqual(out.code, 'expired');
});

test('outbox: delivery bookkeeping tells the truth (queued → delivered / failed)', () => {
  const a = q('a'), b = q('b');
  assert.strictEqual(state.getOutcome(PEER, a.id).state, 'queued');
  state.markDelivered(a, false);
  state.markFailed(b, 'no-such-instance', 'gone');
  assert.strictEqual(state.getOutcome(PEER, a.id).state, 'delivered');
  assert.deepStrictEqual(state.getOutcome(PEER, b.id).code, 'no-such-instance');
  assert.ok(!state.listOutbox(PEER).some(x => x.id === a.id || x.id === b.id));
});

test('seen ledger: remembers ids, bounded', () => {
  assert.ok(!state.hasSeen('abcdef123'));
  state.markSeen('abcdef123');
  assert.ok(state.hasSeen('abcdef123'));
});

test('duplicate links: both machines pick the SAME winner (connection dialled by the smaller install id)', () => {
  const A = 'vAAAAAAAAAAA', B = 'vBBBBBBBBBBB';
  const now = Date.now();
  // connection 1: A dialled B.  connection 2: B dialled A.
  const view = (selfId, peerId) => ({
    c1: { peerId, sid: 's1', role: selfId === A ? 'dial' : 'serve', since: now },
    c2: { peerId, sid: 's2', role: selfId === A ? 'serve' : 'dial', since: now + 5 },
  });
  const winner = (selfId, peerId) => { const v = view(selfId, peerId); return [v.c1, v.c2].sort((x, y) => { const rx = state.sessionRank(x, selfId), ry = state.sessionRank(y, selfId); for (let i = 0; i < 3; i++) if (rx[i] !== ry[i]) return rx[i] < ry[i] ? -1 : 1; return 0; })[0].sid; };
  assert.strictEqual(winner(A, B), winner(B, A));
  assert.strictEqual(winner(A, B), 's1', 'A < B, so the A-dialled connection wins');
  // swap ids: now the B-dialled one wins on both sides
  const w2 = (selfId, peerId) => { const c1 = { peerId, sid: 's1', role: selfId === B ? 'dial' : 'serve', since: 1 }, c2 = { peerId, sid: 's2', role: selfId === B ? 'serve' : 'dial', since: 2 }; return [c1, c2].sort((x, y) => (state.sessionRank(x, selfId)[0] - state.sessionRank(y, selfId)[0]))[0].sid; };
  assert.strictEqual(w2(A, B), w2(B, A));
});

test('duplicate links: live-session registry — loser yields, winner stays; stale/dead entries ignored', () => {
  const self = 'vSELF0000000', peer = 'vZZZZZZZZZZ'; // self < peer
  const dialOld = { peerId: peer, sid: 'old', pid: process.pid, role: 'dial', since: 1000 };
  const dialNew = { peerId: peer, sid: 'new', pid: process.pid, role: 'dial', since: 2000 };
  const serveIn = { peerId: peer, sid: 'in', pid: process.pid, role: 'serve', since: 500 };
  state.registerSession(dialOld);
  assert.strictEqual(state.shouldYield(dialOld, self), null, 'alone → keep');
  state.registerSession(dialNew);
  assert.strictEqual(state.shouldYield(dialOld, self).sid, 'new', 'same direction: newer replaces the (zombie) older');
  assert.strictEqual(state.shouldYield(dialNew, self), null);
  state.registerSession(serveIn); // peer dialled us; self<peer so OUR dialled connections win
  assert.strictEqual(state.shouldYield(serveIn, self).sid, 'new');
  assert.strictEqual(state.shouldYield(dialNew, self), null);
  state.registerSession({ peerId: peer, sid: 'dead', pid: 2 ** 22 + 12345, role: 'dial', since: 9999 }); // dead pid
  assert.strictEqual(state.shouldYield(dialNew, self), null, 'dead pid never wins');
  for (const r of [dialOld, dialNew, serveIn]) state.dropSession(r);
});

test('resolveTarget: host/instance, ambiguity, unknown host, never-connected link', () => {
  state.saveLinks([{ name: 'main', target: 'mainpc', enabled: true, peerId: 'vMAINPEER000' }, { name: 'fresh', target: 'x', enabled: true }]);
  state.writePeer('vMAINPEER000', { name: 'MAIN', connected: false, lastSeen: 1, instances: [{ id: 'DESK-100', label: 'd' }, { id: 'DESK-200', label: 'd' }] });
  assert.strictEqual(state.resolveTarget('main/DESK-100').ok, true);
  assert.strictEqual(state.resolveTarget('main/DESK-100').online, false);
  assert.strictEqual(state.resolveTarget('main/100').instance.id, 'DESK-100', 'pid suffix shorthand');
  assert.match(state.resolveTarget('main/DESK').error, /없습니다|여러/);
  assert.match(state.resolveTarget('nope/x').error, /알 수 없는 호스트/);
  assert.match(state.resolveTarget('fresh/x').error, /한 번도 연결/);
  assert.match(state.resolveTarget('justname').error, /<호스트>\/<인스턴스>/);
  const r = state.sendRemote('main/DESK-200', 'hello');
  assert.ok(r.ok); assert.strictEqual(r.online, false);
  assert.strictEqual(state.listOutbox('vMAINPEER000')[0].to, 'DESK-200');
});
