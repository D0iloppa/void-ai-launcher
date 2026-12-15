'use strict';

/*
 * state.js — everything void link keeps on disk, all under storageDir()/link/. Plain JSON files,
 * written atomically (tmp + rename), no sockets, no locks: the daemon, `serve` processes, UI
 * processes and the CLI coordinate only through these files, which works the same on Windows.
 *
 *   identity.json            {installId, name}              stable random id, generated once
 *   links.json               {links:[{name,target,port,remoteVoid,enabled,peerId,peerName}]}
 *   known-peers.json         peers that dialled in to us (learned from hello)
 *   peers/<peerId>.json      live presence + connection state as seen by the owning session
 *   sessions/<peerId>.<pid>.json   one per live session — used for duplicate-link resolution
 *   outbox/<peerId>/<id>.json      queued messages (bounded: count, bytes, age)
 *   outbox/<peerId>/done/<id>.json delivered / failed records (short lived, for truthful status)
 *   seen.json                ids already delivered to the local mailbox (receiver-side dedupe)
 *   status/<name>.json       the daemon's view of each outgoing link (state, reason, backoff)
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const P = require('./protocol');
const { storageDir } = require('../storage');

const OUTBOX_MAX_COUNT = 200;
const OUTBOX_MAX_BYTES = 1024 * 1024;
const OUTBOX_MAX_AGE_MS = 24 * 3600 * 1000;
const DONE_KEEP_MS = 3600 * 1000;
const DONE_KEEP_COUNT = 50;
const SEEN_MAX = 2000;
const SEEN_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const PRESENCE_FRESH_MS = 45 * 1000;

const linkDir = () => path.join(storageDir(), 'link');
const sub = (...p) => path.join(linkDir(), ...p);

function mkdirp(d) { try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); } catch {} }
function readJson(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } }
function writeJson(file, obj) {
  mkdirp(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
function unlinkQuiet(f) { try { fs.unlinkSync(f); } catch {} }
const safeId = s => String(s).replace(/[^A-Za-z0-9_.-]/g, '_');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

// ── identity ─────────────────────────────────────────────────────────────────────────────────

function identity() {
  const file = sub('identity.json');
  let id = readJson(file, null);
  if (!id || !P.ID_RE.test(id.installId || '')) {
    mkdirp(linkDir());
    const fresh = { installId: 'v' + crypto.randomBytes(9).toString('hex'), createdAt: new Date().toISOString() };
    try { fs.writeFileSync(file, JSON.stringify(fresh), { flag: 'wx', mode: 0o600 }); id = fresh; } catch { id = readJson(file, fresh); }
  }
  const host = P.sanitizeLabel(os.hostname(), 32).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'void';
  const name = (process.env.VOID_LINK_NAME && P.NAME_RE.test(process.env.VOID_LINK_NAME)) ? process.env.VOID_LINK_NAME : host;
  let version = 'unknown';
  try { version = require('../../package.json').version; } catch {}
  return { installId: id.installId, name, version };
}

// ── configured links ─────────────────────────────────────────────────────────────────────────

function loadLinks() {
  const j = readJson(sub('links.json'), null);
  return j && Array.isArray(j.links) ? j.links.filter(l => l && P.NAME_RE.test(l.name || '')) : [];
}
function saveLinks(links) { writeJson(sub('links.json'), { links }); }
function findLink(name) { return loadLinks().find(l => l.name === name) || null; }
function updateLink(name, patch) {
  const links = loadLinks();
  const l = links.find(x => x.name === name);
  if (!l) return null;
  Object.assign(l, patch);
  saveLinks(links);
  return l;
}
function removeLink(name) {
  const links = loadLinks();
  const l = links.find(x => x.name === name);
  if (!l) return false;
  saveLinks(links.filter(x => x.name !== name));
  unlinkQuiet(sub('status', safeId(name) + '.json'));
  return true;
}

// ── peers (presence + connection state) ──────────────────────────────────────────────────────

function aliasFor(peerId, declaredName) {
  const l = loadLinks().find(x => x.peerId === peerId);
  if (l) return l.name;
  const known = readJson(sub('known-peers.json'), { byId: {} });
  const base = P.sanitizeLabel(declaredName || 'peer', 32).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'peer';
  const taken = new Set(loadLinks().map(x => x.name));
  for (const [id, v] of Object.entries(known.byId)) if (id !== peerId) taken.add(v.name);
  let name = known.byId[peerId] ? known.byId[peerId].name : base;
  if (!known.byId[peerId] && taken.has(name)) name = `${base}-${peerId.slice(1, 5)}`;
  known.byId[peerId] = { name, lastSeen: Date.now() };
  writeJson(sub('known-peers.json'), known);
  return name;
}

function writePeer(peerId, obj) { writeJson(sub('peers', safeId(peerId) + '.json'), { peerId, ...obj }); }
function readPeer(peerId) { return readJson(sub('peers', safeId(peerId) + '.json'), null); }
function peerIsOnline(p, now = Date.now()) {
  return !!(p && p.connected && pidAlive(p.sessionPid) && now - (p.lastSeen || 0) < PRESENCE_FRESH_MS);
}
function listPeers() {
  const dir = sub('peers');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch {}
  const out = [];
  for (const f of files) {
    const p = readJson(path.join(dir, f), null);
    if (p && p.peerId) out.push({ ...p, online: peerIsOnline(p) });
  }
  return out;
}

// ── duplicate-session resolution ─────────────────────────────────────────────────────────────
// Rank (lower wins): 1) the connection dialled by the side with the smaller installId — both
// machines compute the same answer; 2) between two connections dialled by the same side, the
// newer one (the older is almost certainly a half-open zombie); 3) pid.

// rec = {peerId, sid (random per session), pid, role:'dial'|'serve', since, via}
function sessionFile(peerId, sid) { return sub('sessions', `${safeId(peerId)}.${safeId(sid)}.json`); }
function registerSession(rec) { writeJson(sessionFile(rec.peerId, rec.sid), { ...rec, ts: Date.now() }); }
function touchSession(rec) { registerSession(rec); }
function dropSession(rec) { unlinkQuiet(sessionFile(rec.peerId, rec.sid)); }
function liveSessions(peerId) {
  const dir = sub('sessions');
  const prefix = safeId(peerId) + '.';
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.startsWith(prefix) && f.endsWith('.json')); } catch {}
  const out = [];
  for (const f of files) {
    const r = readJson(path.join(dir, f), null);
    if (!r || !pidAlive(r.pid) || Date.now() - (r.ts || 0) > PRESENCE_FRESH_MS) { unlinkQuiet(path.join(dir, f)); continue; }
    out.push(r);
  }
  return out;
}
function sessionRank(rec, selfId) {
  const dialer = rec.role === 'dial' ? selfId : rec.peerId;
  const other = rec.role === 'dial' ? rec.peerId : selfId;
  return [dialer < other ? 0 : 1, -(rec.since || 0), rec.sid];
}
function cmpRank(a, b) { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; }
// true if some other live session to the same peer outranks `rec` (and rec should therefore yield).
// Returns the winning record (truthy) or null.
function shouldYield(rec, selfId) {
  const mine = sessionRank(rec, selfId);
  return liveSessions(rec.peerId).find(o => o.sid !== rec.sid && cmpRank(sessionRank(o, selfId), mine) < 0) || null;
}

// ── outbox ───────────────────────────────────────────────────────────────────────────────────

const outDir = peerId => sub('outbox', safeId(peerId));
const doneDir = peerId => path.join(outDir(peerId), 'done');

function listOutbox(peerId) {
  const dir = outDir(peerId);
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch {}
  const out = [];
  for (const f of files) { const e = readJson(path.join(dir, f), null); if (e && e.id) out.push(e); }
  return out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

function finish(entry, state, extra) {
  const dir = doneDir(entry.peerId);
  mkdirp(dir);
  writeJson(path.join(dir, safeId(entry.id) + '.json'), { id: entry.id, to: entry.to, toLabel: entry.toLabel, state, at: Date.now(), createdAt: entry.createdAt, ...extra });
  unlinkQuiet(path.join(outDir(entry.peerId), safeId(entry.id) + '.json'));
  pruneDone(entry.peerId);
}

// age-based expiry → failed records. Called by sessions and on enqueue.
function pruneOutbox(peerId, now = Date.now()) {
  for (const e of listOutbox(peerId)) {
    if (now - e.createdAt > OUTBOX_MAX_AGE_MS) finish(e, 'failed', { code: 'expired', reason: '24시간 넘게 전달되지 못해 폐기됨' });
  }
}
function pruneDone(peerId, now = Date.now()) {
  const dir = doneDir(peerId);
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch {}
  const recs = files.map(f => ({ f, r: readJson(path.join(dir, f), { at: 0 }) })).sort((a, b) => b.r.at - a.r.at);
  recs.forEach((x, i) => { if (i >= DONE_KEEP_COUNT || now - x.r.at > DONE_KEEP_MS * (x.r.state === 'failed' ? 24 : 1)) unlinkQuiet(path.join(dir, x.f)); });
}

function enqueue(peerId, { to, toLabel, body, task_id = 'general', fromInstance, fromLabel }) {
  if (typeof body !== 'string' || !body.trim()) throw new Error('빈 메시지는 보낼 수 없습니다');
  if (body.length > P.MAX_BODY) throw new Error(`메시지가 너무 깁니다 (최대 ${P.MAX_BODY}자)`);
  pruneOutbox(peerId);
  const cur = listOutbox(peerId);
  if (cur.length >= OUTBOX_MAX_COUNT) throw new Error(`보낼 편지함이 가득 찼습니다 (${OUTBOX_MAX_COUNT}건) — 상대가 오랫동안 오프라인입니다`);
  const bytes = cur.reduce((n, e) => n + Buffer.byteLength(e.body || ''), 0);
  if (bytes + Buffer.byteLength(body) > OUTBOX_MAX_BYTES) throw new Error('보낼 편지함 용량(1MiB)을 초과했습니다');
  const entry = {
    id: crypto.randomBytes(12).toString('hex'), peerId, to, toLabel: toLabel || to, body, task_id,
    seedType: 'msg', fromInstance, fromLabel, createdAt: Date.now(), attempts: 0,
  };
  writeJson(path.join(outDir(peerId), entry.id + '.json'), entry);
  return entry;
}

function markDelivered(entry, dup) { finish(entry, 'delivered', { dup: !!dup }); }
function markFailed(entry, code, reason) { finish(entry, 'failed', { code, reason }); }
function noteAttempt(entry, err) {
  const f = path.join(outDir(entry.peerId), safeId(entry.id) + '.json');
  const cur = readJson(f, null);
  if (cur) writeJson(f, { ...cur, attempts: (cur.attempts || 0) + 1, lastError: err || cur.lastError });
}
function getOutcome(peerId, id) {
  if (readJson(path.join(outDir(peerId), safeId(id) + '.json'), null)) return { state: 'queued' };
  return readJson(path.join(doneDir(peerId), safeId(id) + '.json'), null);
}
function listDone(peerId) {
  const dir = doneDir(peerId);
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch {}
  return files.map(f => readJson(path.join(dir, f), null)).filter(Boolean).sort((a, b) => b.at - a.at);
}

// ── receiver-side dedupe ledger ──────────────────────────────────────────────────────────────

function hasSeen(id) { return !!(readJson(sub('seen.json'), { ids: {} }).ids || {})[id]; }
function markSeen(id) {
  const j = readJson(sub('seen.json'), { ids: {} });
  const ids = j.ids || {};
  const now = Date.now();
  ids[id] = now;
  const keys = Object.keys(ids).filter(k => now - ids[k] < SEEN_MAX_AGE_MS).sort((a, b) => ids[b] - ids[a]).slice(0, SEEN_MAX);
  const kept = {}; for (const k of keys) kept[k] = ids[k];
  writeJson(sub('seen.json'), { ids: kept });
}

// ── daemon-side connection status ────────────────────────────────────────────────────────────

function writeStatus(name, obj) { writeJson(sub('status', safeId(name) + '.json'), { name, ...obj, ts: Date.now() }); }
function readStatus(name) { return readJson(sub('status', safeId(name) + '.json'), null); }

// `void link connect` pokes a sleeping (backing-off) link so the daemon retries now.
function kick(name) { try { fs.mkdirSync(sub('kick'), { recursive: true, mode: 0o700 }); fs.writeFileSync(sub('kick', safeId(name)), String(Date.now())); } catch {} }
function takeKick(name) { const f = sub('kick', safeId(name)); if (!fs.existsSync(f)) return false; unlinkQuiet(f); return true; }

// ── target resolution: "<host>/<instance>" ───────────────────────────────────────────────────

// → {ok:true, peerId, alias, instance, online} | {ok:false, error}
function resolveTarget(spec) {
  const m = /^([^/]+)\/(.+)$/.exec(String(spec || ''));
  if (!m) return { ok: false, error: `대상은 <호스트>/<인스턴스> 형식이어야 합니다 (예: main/laptop-1234). 'void link peers' 로 목록을 보세요` };
  const [, host, inst] = m;
  const link = loadLinks().find(l => l.name === host);
  let peerId = link && link.peerId;
  if (!peerId) { const k = readJson(sub('known-peers.json'), { byId: {} }); peerId = Object.keys(k.byId).find(id => k.byId[id].name === host); }
  if (!peerId) {
    return { ok: false, error: link
      ? `'${host}' 는 아직 한 번도 연결된 적이 없어 상대 인스턴스를 알 수 없습니다. 먼저 'void link test ${host}' 로 연결을 확인하세요` : `알 수 없는 호스트 '${host}' ('void link list')` };
  }
  const p = readPeer(peerId);
  const list = (p && p.instances) || [];
  const exact = list.find(i => i.id === inst);
  const loose = exact ? [exact] : list.filter(i => i.id.endsWith('-' + inst) || i.id.endsWith('_' + inst));
  if (loose.length === 0) return { ok: false, error: `'${host}' 에 인스턴스 '${inst}' 가 없습니다 (마지막으로 알려진 목록: ${list.map(i => i.id).join(', ') || '없음'})` };
  if (loose.length > 1) return { ok: false, error: `'${inst}' 가 여러 인스턴스와 일치합니다: ${loose.map(i => i.id).join(', ')}` };
  return { ok: true, peerId, alias: host, instance: loose[0], online: peerIsOnline(p) };
}

// Enqueue a message for "<host>/<instance>". The outbox is the single hand-off point: whichever
// process owns the live connection (daemon or serve) picks it up within ~1s.
function sendRemote(spec, body, { fromInstance = 'cli', fromLabel = '', task_id = 'general' } = {}) {
  const r = resolveTarget(spec);
  if (!r.ok) return r;
  try {
    const entry = enqueue(r.peerId, { to: r.instance.id, toLabel: `${r.alias}/${r.instance.id}`, body, task_id, fromInstance, fromLabel: fromLabel || identity().name });
    return { ok: true, entry, peerId: r.peerId, alias: r.alias, online: r.online };
  } catch (e) { return { ok: false, error: e.message }; }
}

// for the M overlay: how many outgoing remote messages are still waiting / have failed (all peers)
function outboxSummary() {
  let queued = 0, failed = 0;
  let dirs = [];
  try { dirs = fs.readdirSync(sub('outbox')); } catch {}
  for (const d of dirs) {
    try { queued += fs.readdirSync(path.join(sub('outbox'), d)).filter(f => f.endsWith('.json')).length; } catch {}
    failed += listDone(d).filter(x => x.state === 'failed').length;
  }
  return { queued, failed };
}

// remote instances for the UI picker: [{peerId, alias, online, instance}]
function remoteInstances() {
  const out = [];
  for (const p of listPeers()) {
    const alias = aliasFor(p.peerId, p.name);
    for (const instance of p.instances || []) out.push({ peerId: p.peerId, alias, online: p.online, instance });
  }
  return out;
}

module.exports = {
  OUTBOX_MAX_COUNT, OUTBOX_MAX_BYTES, OUTBOX_MAX_AGE_MS, PRESENCE_FRESH_MS,
  linkDir, readJson, writeJson, pidAlive,
  identity, loadLinks, saveLinks, findLink, updateLink, removeLink, aliasFor,
  writePeer, readPeer, listPeers, peerIsOnline,
  registerSession, touchSession, dropSession, liveSessions, shouldYield, sessionRank,
  listOutbox, enqueue, markDelivered, markFailed, noteAttempt, getOutcome, listDone, pruneOutbox,
  hasSeen, markSeen, writeStatus, readStatus, kick, takeKick, resolveTarget, sendRemote, remoteInstances, outboxSummary,
};
