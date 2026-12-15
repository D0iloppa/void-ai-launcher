'use strict';

/*
 * runtime.js — glue between the protocol engine (session.js) and this install's real resources:
 * the local instance registry (presence), the dJinn message store (delivery), and the file-based
 * outbox / peer / session state (state.js). The daemon (manager.js, dialling side) and
 * `link serve` (serve.js, ssh-launched side) both call runLinkSession(); only the role differs.
 */

const crypto = require('crypto');
const { createSession } = require('./session');
const P = require('./protocol');
const state = require('./state');

function storeAvailable() {
  try { return !!require('../messaging/store').getGraph(); } catch { return false; }
}

function localInstances() {
  const reg = require('../messaging/registry');
  return reg.listPeers({ includeSelf: true }).map(e => ({
    id: e.id,
    label: e.label || '',
    tool: e.tool || '',
    session: e.session || '',
    cwd: String(e.cwd || '').split(/[\\/]/).filter(Boolean).pop() || '', // basename only, never the full path
  }));
}

/*
 * deliver — runs on the RECEIVING side. Ack is returned (and therefore sent) only after the
 * message is in the local mailbox store; any failure before that is a nack the sender will retry
 * (store-unavailable) or give up on (no-such-instance).
 */
async function deliver(frame, peer, { alias } = {}) {
  const id = frame.id;
  if (state.hasSeen(id)) return { ok: true, dup: true };
  const reg = require('../messaging/registry');
  if (!reg.listPeers({ includeSelf: true }).some(e => e.id === frame.to)) {
    return { ok: false, code: 'no-such-instance', reason: `수신 인스턴스 '${P.sanitizeLabel(frame.to, 40)}' 가 더 이상 실행 중이 아닙니다` };
  }
  const body = P.sanitizeText(frame.body);
  if (!body.trim()) return { ok: false, code: 'empty', reason: '내용이 비어 있습니다' };
  const host = alias || peer.name;
  const fromInst = P.sanitizeLabel(frame.from && frame.from.instance, 64);
  const fromLabel = P.sanitizeLabel(frame.from && frame.from.label, 48);
  let res;
  try {
    res = require('../messaging/store').putRemoteMessage(frame.to, {
      id, body,
      from: `${host}/${fromInst || '?'}`,
      fromLabel: `${host}/${fromLabel || fromInst || '?'}`,
      timestamp: new Date().toISOString(),
      task_id: P.sanitizeLabel(frame.task_id || 'general', 32) || 'general',
      origin: { host, installId: peer.installId, declaredName: peer.name, instance: fromInst },
    });
  } catch (e) {
    return { ok: false, code: 'store-unavailable', reason: '수신측 메시지 저장소(better-sqlite3)를 사용할 수 없어 저장하지 못했습니다', retry: true };
  }
  state.markSeen(id);
  return { ok: true, dup: res.duplicate };
}

/*
 * runLinkSession({input, output, role:'dial'|'serve', link?, log?, timers?, requireMarker?})
 *   → Promise<closeInfo>. `link` (dial role) is the links.json entry being served.
 */
function runLinkSession({ input, output, role, link = null, log = () => {}, timers = {}, requireMarker = false, onReady, onPhase } = {}) {
  const self = state.identity();
  const hasStore = storeAvailable();
  const sid = crypto.randomBytes(6).toString('hex');
  const me = { peerId: null, sid, pid: process.pid, role, since: Date.now(), via: link ? link.name : 'inbound' };
  let alias = null;
  let lastTouch = 0;
  let sessionRef = null;

  // The peer file describes the *best* live session to that peer. While a duplicate is still being
  // resolved, only the session that outranks all others may write it (a yielding loser must not
  // clobber the winner, and the winner must not be locked out because the loser wrote first).
  const ownsPeerFile = () => !state.shouldYield(me, self.installId);
  let myInstances = null; // last presence this session received; kept so a takeover loses nothing
  const writePeer = (extra = {}) => {
    if (!me.peerId || !ownsPeerFile()) return;
    const prev = state.readPeer(me.peerId) || {};
    state.writePeer(me.peerId, {
      name: sessionRef.peer.name, alias, ver: sessionRef.peer.ver, role, via: me.via,
      connected: true, lastSeen: Date.now(), sessionPid: process.pid, sessionSid: sid, since: me.since,
      peerStore: sessionRef.peer.caps.includes('msg'), instances: myInstances || prev.instances || [], ...extra,
    });
  };

  const hooks = {
    getPresence: localInstances,
    onHello(peer) {
      if (peer.installId === self.installId) return { ok: false, code: 'self-link', reason: '이 링크는 자기 자신(같은 void 설치본)을 가리킵니다' };
      if (role === 'dial' && link) {
        if (link.peerId && link.peerId !== peer.installId) {
          return { ok: false, code: 'peer-changed', reason: `상대 설치본 id 가 처음 연결 때와 다릅니다 (다른 기기에 연결됨?). 의도한 것이라면 'void link rm ${link.name}' 후 다시 add 하세요` };
        }
        if (!link.peerId) { state.updateLink(link.name, { peerId: peer.installId, peerName: peer.name }); link.peerId = peer.installId; }
      }
      me.peerId = peer.installId;
      alias = state.aliasFor(peer.installId, peer.name);
      state.registerSession(me);
      const winner = state.shouldYield(me, self.installId);
      if (winner) return { ok: false, code: 'duplicate', reason: `같은 상대(${alias})로 이미 더 우선인 연결이 있습니다 (${winner.via || winner.role}, pid ${winner.pid})` };
      return { ok: true };
    },
    onPresence(peer, instances) { myInstances = instances; writePeer(); },
    deliver: (frame, peer) => deliver(frame, peer, { alias }),
    listOutbox: () => (me.peerId ? state.listOutbox(me.peerId) : []),
    onAck(entry, r) {
      if (r.ok) state.markDelivered(entry, r.dup);
      else if (!r.retry) state.markFailed(entry, r.code || 'rejected', r.reason || '상대가 거부했습니다');
      else state.noteAttempt(entry, `${r.code || 'retry'}: ${r.reason || ''}`);
    },
    tick(sess) {
      const now = Date.now();
      if (me.peerId && now - lastTouch > 5000) {
        lastTouch = now;
        state.touchSession(me);
        state.pruneOutbox(me.peerId);
        writePeer();
      }
      if (me.peerId && state.shouldYield(me, self.installId)) sess.close('duplicate');
    },
  };

  const session = createSession({
    input, output, role, self, hooks, timers, requireMarker,
    caps: hasStore ? ['presence', 'msg'] : ['presence'],
  });
  sessionRef = session;
  session.storeAvailable = hasStore;
  session.on('ready', peer => {
    writePeer();
    if (onReady) onReady(peer, session);
    if (!hasStore) log('이 설치본은 메시지 저장소(better-sqlite3)를 쓸 수 없어 메시지를 받지 않습니다 (presence 만 교환)');
  });
  if (onPhase) session.on('presence', i => onPhase('presence', i));

  const finished = session.start().then(info => {
    if (me.peerId) {
      if (ownsPeerFile()) {
        const prev = state.readPeer(me.peerId) || {};
        state.writePeer(me.peerId, { ...prev, connected: false, lastSeen: Date.now(), sessionPid: null, sessionSid: null, endedReason: info.reason });
      }
      state.dropSession(me);
    }
    return { ...info, self, peerAlias: alias };
  });
  finished.session = session; // so callers can close() it (signals, link removed, shutdown)
  return finished;
}

module.exports = { runLinkSession, deliver, localInstances, storeAvailable };
