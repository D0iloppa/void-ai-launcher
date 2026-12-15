'use strict';

/*
 * session.js — the protocol engine. Takes a duplex ({input: Readable, output: Writable}) and
 * knows nothing about ssh, files or the message store: everything environmental comes in through
 * `hooks`, so a WebSocket (or in-memory pipe, as the tests use) can be plugged in later.
 *
 * Lifecycle: [serve side writes the start marker] → both sides send `hello` → negotiate proto
 * version + capabilities → `ready` → presence / msg / ping traffic → `bye` or stream end.
 *
 * hooks (all optional unless noted):
 *   getPresence()                  → [{id,label,tool,session,cwd}]   local live instances
 *   onHello(peer)                  → {ok:false,code,reason} to refuse the peer (self-link, pin…)
 *   onPresence(peer, instances)
 *   deliver(frame, peer)  [async]  → {ok:true,dup?} | {ok:false,code,reason,retry?}   store the msg
 *   listOutbox()                   → [{id,to,body,task_id,seedType,fromInstance,fromLabel,createdAt}]
 *   onAck(entry, result)           result = the ack frame fields {ok,code,reason,retry,dup}
 *   tick()                         called once per tick (file heartbeats, duplicate-yield checks)
 *
 * Operations are table-driven (this.ops): { type: { cap, handler(frame, session) } }. A handler
 * returns an object that is sent back as {t:'ack', re:<rid>, ...result} when the request had a
 * `rid`. Unknown types and un-negotiated capabilities get {t:'err', re, code} (if a rid is
 * present) and are otherwise ignored. See docs/void-link.md "adding an operation".
 */

const { EventEmitter } = require('events');
const P = require('./protocol');

const DEFAULT_TIMERS = {
  tickMs: 1000,          // engine tick: outbox pump, presence diff, hooks.tick
  heartbeatMs: 15000,    // ping interval
  deadMs: 45000,         // no frame at all for this long → peer is dead
  handshakeMs: 15000,    // hello must arrive within this
  ackTimeoutMs: 30000,   // msg without ack → treat the link as dead, message stays queued
  retryAfterMs: 30000,   // after a retryable nack, do not resend the same message for this long
};
const WINDOW = 8; // max un-acked msg frames in flight

class Session extends EventEmitter {
  constructor({ input, output, role, self, caps = P.KNOWN_CAPS, hooks = {}, timers = {}, requireMarker = false, now = Date.now } = {}) {
    super();
    this.input = input; this.output = output; this.role = role; this.self = self;
    this.caps = caps.filter(c => P.KNOWN_CAPS.includes(c));
    this.hooks = hooks; this.t = { ...DEFAULT_TIMERS, ...timers }; this.now = now;
    this.state = 'handshake';
    this.peer = null;           // {installId,name,ver,role,caps,proto}
    this.effectiveCaps = new Set();
    this.proto = null;
    this.startedAt = now(); this.readyAt = null;
    this.lastRx = now(); this.lastPresenceJson = null; this.pingN = 0; this.lastPing = 0; this.rtt = null;
    this.inflight = new Map();  // msg id → {entry, sentAt}
    this.blocked = new Map();   // msg id → retry-after ts
    this.rid = 0;
    this.stats = { garbage: 0, oversize: 0, noise: 0, sent: 0, acked: 0, received: 0 };
    this._rx = Promise.resolve();
    this._closed = false;
    this.done = new Promise(res => { this._resolveDone = res; });
    this.ops = {
      presence: { cap: 'presence', handler: f => this._opPresence(f) },
      msg: { cap: 'msg', handler: f => this._opMsg(f) },
      ping: { handler: f => { this._send({ t: 'pong', n: f.n }); } },
      pong: { handler: f => { if (f.n === this.pingN && this.lastPing) this.rtt = this.now() - this.lastPing; this.emit('pong', this.rtt); } },
      bye: { handler: f => { this.close('peer-bye:' + (f.code || ''), { silent: true, detail: f }); } },
      hello: { handler: f => this._onHello(f) },
    };

    this.reader = new P.FrameReader({
      requireMarker,
      onFrame: f => this._onFrame(f),
      onDrop: kind => { this.stats[kind === 'garbage' ? 'garbage' : kind === 'oversize' ? 'oversize' : 'noise']++; },
      onFatal: why => this.close(why),
    });
    this._onData = c => { this.lastRx = this.now(); this.reader.feed(c); };
    this._onEnd = () => this.close('stream-end');
    this._onErr = e => this.close('io-error', { detail: e && e.message });
    input.on('data', this._onData); input.on('end', this._onEnd); input.on('close', this._onEnd); input.on('error', this._onErr);
    output.on('error', this._onErr);
  }

  start() {
    if (this.role === 'serve') this._raw('\n' + P.MARKER + '\n');
    this._send({
      t: 'hello', id: this.self.installId, name: this.self.name, ver: this.self.version || '',
      proto: { min: P.PROTO_MIN, max: P.PROTO_MAX }, caps: this.caps, role: this.role,
    });
    this.timer = setInterval(() => this._tick(), this.t.tickMs);
    return this.done;
  }

  // ── output ────────────────────────────────────────────────────────────────────────────────
  _raw(s) { if (this._closed) return false; try { this.output.write(s); return true; } catch (e) { this.close('io-error', { detail: e.message }); return false; } }
  _send(obj) {
    let line;
    try { line = P.encodeFrame(obj); } catch { return false; }
    return this._raw(line);
  }

  // ── input ─────────────────────────────────────────────────────────────────────────────────
  _onFrame(f) {
    if (this._closed) return;
    // ack / err frames answer our own requests; they are not operations
    if (f.t === 'ack' && f.re != null) return this._onAckFrame(f);
    if (f.t === 'err' && f.re != null) return this._onAckFrame({ re: f.re, ok: false, code: f.code, reason: f.reason, retry: true });
    // Everything below runs in arrival order on one promise chain, and the handshake/capability
    // gates are evaluated when a frame is *handled* (not when it arrives): hello and the frames that
    // follow it often come in one chunk, and the gates only become true once hello was processed.
    this._rx = this._rx.then(async () => {
      if (this._closed) return;
      if (this.state === 'handshake' && f.t !== 'hello' && f.t !== 'bye') return; // ignore pre-hello traffic
      const op = this.ops[f.t];
      if (!op) { if (f.rid != null) this._send({ t: 'err', re: f.rid, code: 'unknown-type' }); return; }
      if (op.cap && !this.effectiveCaps.has(op.cap)) { if (f.rid != null) this._send({ t: 'err', re: f.rid, code: 'cap-not-negotiated' }); return; }
      let res;
      try { res = await op.handler(f, this); } catch (e) { res = { ok: false, code: 'handler-error', reason: String(e && e.message || e).slice(0, 200), retry: true }; }
      if (f.rid != null && res) this._send({ t: 'ack', re: f.rid, ...res });
    }).catch(() => {});
  }

  _onAckFrame(f) {
    const ent = this.inflight.get(f.re);
    if (!ent) return;
    this.inflight.delete(f.re);
    if (f.ok) this.stats.acked++;
    else if (f.retry) this.blocked.set(f.re, this.now() + this.t.retryAfterMs);
    try { this.hooks.onAck && this.hooks.onAck(ent.entry, { ok: !!f.ok, code: f.code, reason: f.reason, retry: !!f.retry, dup: !!f.dup }); } catch {}
  }

  _onHello(f) {
    if (this.peer) return;
    const range = P.parseProtoRange(f.proto);
    if (!range || typeof f.id !== 'string' || !P.ID_RE.test(f.id)) {
      this._bye('bad-hello', '상대의 hello 가 올바르지 않습니다'); return;
    }
    const neg = P.negotiate({ min: P.PROTO_MIN, max: P.PROTO_MAX }, range);
    if (!neg.ok) { this.peerRaw = f; this._bye('version-mismatch', neg.reason, { peerProto: range }); return; }
    const caps = Array.isArray(f.caps) ? f.caps.filter(c => typeof c === 'string') : [];
    this.peer = {
      installId: f.id, name: P.sanitizeLabel(f.name || '', 32) || 'unknown', ver: P.sanitizeLabel(f.ver || '', 24),
      role: f.role, caps, proto: neg.proto, protoRange: range,
    };
    this.proto = neg.proto;
    for (const c of this.caps) if (caps.includes(c)) this.effectiveCaps.add(c);
    // 'msg' is directional: advertising it means "I can STORE incoming messages". A side without a
    // store can still send (the other side stores), so it is not part of the symmetric intersection.
    this.peerCanReceive = caps.includes('msg');
    if (this.caps.includes('msg')) this.effectiveCaps.add('msg'); // we can receive
    else this.effectiveCaps.delete('msg');
    let verdict = null;
    try { verdict = this.hooks.onHello && this.hooks.onHello(this.peer, this); } catch (e) { verdict = { ok: false, code: 'hook-error', reason: e.message }; }
    if (verdict && verdict.ok === false) { this._bye(verdict.code || 'refused', verdict.reason || ''); return; }
    this.state = 'ready'; this.readyAt = this.now();
    this.emit('ready', this.peer);
    this._tick(true);
  }

  _opPresence(f) {
    const inst = P.cleanInstances(f.instances);
    try { this.hooks.onPresence && this.hooks.onPresence(this.peer, inst); } catch {}
    this.emit('presence', inst);
  }

  async _opMsg(f) {
    this.stats.received++;
    if (typeof f.id !== 'string' || !P.ID_RE.test(f.id) || typeof f.to !== 'string' || typeof f.body !== 'string') {
      return { ok: false, code: 'bad-frame', reason: '메시지 형식 오류' };
    }
    if (f.seedType != null && f.seedType !== 'msg') {
      return { ok: false, code: 'unsupported-seed', reason: `호스트 간 '${P.sanitizeLabel(f.seedType, 16)}' 전송은 지원하지 않습니다 (로컬 파일 포인터 포함)` };
    }
    if (!this.hooks.deliver) return { ok: false, code: 'no-store', reason: '이 설치본은 메시지를 저장할 수 없습니다', retry: true };
    return this.hooks.deliver(f, this.peer);
  }

  // ── periodic ──────────────────────────────────────────────────────────────────────────────
  _tick(first) {
    if (this._closed) return;
    const now = this.now();
    if (this.state === 'handshake') {
      if (now - this.startedAt > this.t.handshakeMs) this.close('handshake-timeout');
      return;
    }
    if (now - this.lastRx > this.t.deadMs) { this.close('dead-peer'); return; }
    if (this.state !== 'ready') return;
    if (first || now - this.lastPing >= this.t.heartbeatMs) { this.lastPing = now; this.pingN++; this._send({ t: 'ping', n: this.pingN }); }
    try { this.hooks.tick && this.hooks.tick(this); } catch {}
    if (this._closed) return;
    this._pumpPresence();
    this._pumpOutbox(now);
  }

  _pumpPresence() {
    if (!this.effectiveCaps.has('presence') || !this.hooks.getPresence) return;
    let inst;
    try { inst = this.hooks.getPresence() || []; } catch { return; }
    inst = inst.slice(0, P.MAX_INSTANCES);
    const json = JSON.stringify(inst);
    if (json === this.lastPresenceJson) return;
    if (this._send({ t: 'presence', instances: inst })) this.lastPresenceJson = json;
  }

  _pumpOutbox(now) {
    if (!this.peerCanReceive || !this.hooks.listOutbox) return;
    for (const [id, ent] of this.inflight) {
      if (now - ent.sentAt > this.t.ackTimeoutMs) { this.close('ack-timeout'); return; }
    }
    let list;
    try { list = this.hooks.listOutbox(this.peer) || []; } catch { return; }
    for (const entry of list) {
      if (this.inflight.size >= WINDOW) break;
      if (this.inflight.has(entry.id)) continue;
      const until = this.blocked.get(entry.id);
      if (until && until > now) continue;
      const frame = {
        t: 'msg', rid: entry.id, id: entry.id, to: entry.to, body: entry.body, seedType: 'msg',
        task_id: entry.task_id || 'general', from: { instance: entry.fromInstance, label: entry.fromLabel }, ts: entry.createdAt,
      };
      let line;
      try { line = P.encodeFrame(frame); } catch {
        try { this.hooks.onAck && this.hooks.onAck(entry, { ok: false, code: 'too-large', reason: '메시지가 너무 큽니다', retry: false }); } catch {}
        continue;
      }
      this.inflight.set(entry.id, { entry, sentAt: now });
      this.stats.sent++;
      if (!this._raw(line)) return;
    }
  }

  // ── close ─────────────────────────────────────────────────────────────────────────────────
  _bye(code, reason, extra = {}) {
    this._send({ t: 'bye', code, reason });
    this.close(code, { silent: true, detail: { reason, ...extra } });
  }

  close(reason, opts = {}) {
    if (this._closed) return;
    if (!opts.silent && this.state !== 'handshake') this._send({ t: 'bye', code: 'close', reason });
    this._closed = true;
    this.state = 'closed';
    clearInterval(this.timer);
    this.input.removeListener('data', this._onData);
    this.input.removeListener('end', this._onEnd);
    this.input.removeListener('close', this._onEnd);
    try { this.output.end && this.output.end(); } catch {}
    const info = { reason, detail: opts.detail || null, peer: this.peer, readyAt: this.readyAt, stats: this.stats };
    this.emit('close', info);
    this._resolveDone(info);
  }
}

function createSession(opts) { return new Session(opts); }

module.exports = { Session, createSession, DEFAULT_TIMERS };
