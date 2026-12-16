'use strict';
// void import <zip> — void export 가 만든 zip(또는 sync 로 받은 프로필)을 이 PC 의 claude 프로필에 반영한다.
// 입력은 신뢰하지 않는다: 크기/개수 상한, 경로 탈출·중복·CRC·압축방식·JSON 형태를 검증하고, 하나라도 틀리면 아무것도 쓰지 않는다.
// 로그인 내용(토큰/이메일)은 어떤 출력·오류에도 넣지 않는다. 사람이 치는 CLI 전용(MCP/자동 경로 없음).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { crc32, defaultStore, CRED, DEFAULT_NOTE } = require('./voidExport');

const LIM = { zip: 4 << 20, entries: 100, file: 64 << 10, total: 8 << 20, profiles: 50 };
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/; // lib/sessions.js 세션명 규칙과 동일
const FILE_RE = /^[^/\\\x00-\x1f\x7f:*?"<>|]+\.credentials\.json$/;

const HELP = [
  'void import — void export 로 만든 zip 의 Claude 로그인 파일을 이 PC 의 프로필에 반영합니다.',
  '',
  '사용법:',
  '  void import <zip> [--yes] [--force] [--with-default]',
  '',
  '  - manifest 기준으로 프로필을 만듭니다. 같은 이름의 claude 프로필이 있으면 그 폴더의 로그인 파일만 바꾸고',
  '    다른 설정은 건드리지 않습니다. 없으면 이 PC 의 기본 위치에 새 프로필을 만듭니다(보낸 쪽 경로는 쓰지 않음).',
  '  - 시작 전에 신규/갱신/건너뜀 목록을 보여 주고 y/N 으로 확인합니다. --yes 로 확인 생략.',
  '  - 기존 로그인의 만료 시각이 더 늦으면 오래된 것으로 덮지 않고 건너뜁니다. --force 로만 덮어씁니다.',
  '  - 기본 로그인(~/.claude)은 --with-default 일 때만 덮어씁니다.',
  '  - 갱신은 같은 폴더에서 임시 파일 → rename 으로 하고, 이전 파일은 .void-bak 로 1개만 남깁니다.',
  '',
  '이 파일만 있으면 해당 계정으로 로그인한 것과 같습니다. ' + DEFAULT_NOTE,
].join('\n');

// ── zip 읽기 (stored, deflate 만) ───────────────────────────
function bad(msg) { return new Error('zip 형식 오류: ' + msg); }

function readZip(buf) {
  if (buf.length > LIM.zip) throw bad('파일이 너무 큼');
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw bad('끝 레코드 없음');
  const n = buf.readUInt16LE(e + 10), cdSize = buf.readUInt32LE(e + 12), cdOff = buf.readUInt32LE(e + 16);
  if (n === 0xffff || cdOff === 0xffffffff) throw bad('zip64 미지원');
  if (n > LIM.entries) throw bad('항목이 너무 많음');
  if (cdOff + cdSize > e) throw bad('중앙 디렉터리 범위');
  const out = new Map(), seen = new Set();
  let p = cdOff, total = 0;
  for (let i = 0; i < n; i++) {
    if (p + 46 > cdOff + cdSize || buf.readUInt32LE(p) !== 0x02014b50) throw bad('중앙 디렉터리 항목');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    if (p + 46 + nl + xl + cl > cdOff + cdSize) throw bad('항목 길이');
    const rawName = buf.subarray(p + 46, p + 46 + nl);
    p += 46 + nl + xl + cl;
    let name; try { name = new TextDecoder('utf-8', { fatal: true }).decode(rawName); } catch { throw bad('이름 인코딩'); }
    if (flags & 1) throw bad('암호화된 항목');
    if (method !== 0 && method !== 8) throw bad('지원하지 않는 압축 방식');
    if (!name || name.endsWith('/') || /[\\\x00-\x1f\x7f]/.test(name) || name.includes('/') || name === '.' || name === '..' || name.includes('..')) throw bad('허용되지 않는 이름');
    const key = name.toLowerCase();
    if (seen.has(key)) throw bad('중복 이름');
    seen.add(key);
    if (usize > LIM.file || csize > LIM.file + 1024) throw bad('항목이 너무 큼');
    total += usize; if (total > LIM.total) throw bad('전체 해제 크기 초과');
    if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) throw bad('로컬 헤더');
    const lnl = buf.readUInt16LE(lo + 26), lxl = buf.readUInt16LE(lo + 28), ds = lo + 30 + lnl + lxl;
    if (!buf.subarray(lo + 30, lo + 30 + lnl).equals(rawName)) throw bad('로컬/중앙 이름 불일치');
    if (ds + csize > cdOff) throw bad('데이터 범위');
    const raw = buf.subarray(ds, ds + csize);
    let data;
    if (method === 0) { if (csize !== usize) throw bad('크기 불일치'); data = Buffer.from(raw); }
    else { try { data = zlib.inflateRawSync(raw, { maxOutputLength: usize + 1 }); } catch { throw bad('해제 실패 또는 선언 크기 초과'); } }
    if (data.length !== usize) throw bad('크기 불일치');
    if (crc32(data) !== crc) throw bad('CRC 불일치');
    out.set(name, data);
  }
  return out;
}

// 로그인 파일 형식 검증. 통과하면 만료 시각(없으면 null)을 돌려준다. 내용은 오류에 넣지 않는다.
function checkCred(buf) {
  let j; try { j = JSON.parse(buf.toString('utf8')); } catch { throw bad('로그인 파일이 JSON 이 아님'); }
  const o = j && j.claudeAiOauth;
  if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.accessToken !== 'string' || !o.accessToken) throw bad('claudeAiOauth 객체가 없음');
  if (o.expiresAt != null && !(typeof o.expiresAt === 'number' && Number.isFinite(o.expiresAt))) throw bad('expiresAt 형식');
  return typeof o.expiresAt === 'number' ? o.expiresAt : null;
}

// items: [{name|null, default, data:Buffer}] — sync 로 받은 것도 같은 검증을 거친다. 틀리면 throw.
function checkItems(items) {
  if (!Array.isArray(items) || !items.length || items.length > LIM.profiles) throw bad('프로필 개수');
  const names = new Set(); let defaults = 0;
  return items.map(i => {
    if (!i || !Buffer.isBuffer(i.data) || i.data.length > LIM.file) throw bad('항목 데이터');
    if (i.default === true) { if (++defaults > 1) throw bad('기본 로그인 중복'); }
    else {
      if (typeof i.name !== 'string' || !NAME_RE.test(i.name) || i.name.length > 64) throw bad('프로필 이름 규칙 위반');
      if (names.has(i.name.toLowerCase())) throw bad('프로필 이름 중복');
      names.add(i.name.toLowerCase());
    }
    return { name: i.default === true ? null : i.name, default: i.default === true, data: i.data, expiresAt: checkCred(i.data) };
  });
}

function parseArchive(zipBuf) {
  const files = readZip(zipBuf);
  const mb = files.get('manifest.json');
  if (!mb) throw bad('manifest.json 없음');
  let m; try { m = JSON.parse(mb.toString('utf8')); } catch { throw bad('manifest 가 JSON 이 아님'); }
  if (!m || m.format !== 'void-credentials' || m.version !== 1) throw bad('지원하지 않는 형식 버전');
  if (m.tool !== 'claude') throw bad('지원하지 않는 도구 종류');
  if (!Array.isArray(m.profiles)) throw bad('manifest.profiles');
  const listed = new Set(), raw = [];
  for (const p of m.profiles) {
    if (!p || typeof p.file !== 'string' || !FILE_RE.test(p.file) || listed.has(p.file.toLowerCase())) throw bad('manifest 파일명');
    listed.add(p.file.toLowerCase());
    const data = files.get(p.file);
    if (!data) throw bad('manifest 에 있는 파일이 zip 에 없음');
    raw.push({ name: p.name, default: p.default === true, data });
  }
  for (const f of files.keys()) if (f !== 'manifest.json' && !listed.has(f.toLowerCase())) throw bad('manifest 에 없는 파일');
  return checkItems(raw);
}

// ── 반영 계획 ───────────────────────────────────────────────
const realOf = (d, platform) => { let r = d; try { r = fs.realpathSync(d); } catch {} return platform === 'win32' ? r.toLowerCase() : r; };

function readExisting(file) {
  let st; try { st = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return { none: true }; return { skip: '읽을 수 없음 (' + e.code + ')' }; }
  if (st.isSymbolicLink()) return { skip: '로그인 파일이 심볼릭 링크라 건드리지 않음' };
  if (!st.isFile()) return { skip: '로그인 파일이 일반 파일이 아님' };
  const data = fs.readFileSync(file);
  let exp = null; try { const v = JSON.parse(data.toString('utf8')).claudeAiOauth.expiresAt; if (typeof v === 'number' && Number.isFinite(v)) exp = v; } catch {}
  return { data, exp };
}

// 반환: [{label, item, action:'new'|'update'|'skip', reason, dir, session, notes[]}]
function plan(items, { store = defaultStore(), withDefault = false, force = false } = {}) {
  const platform = store.platform;
  const sessions = store.sessions().filter(s => (s.toolCommand || 'claude') === 'claude');
  const owners = new Map(); // realpath → 사용 중인 프로필 이름
  const dirCount = new Map();
  for (const s of sessions) {
    const k = realOf(s.configDir || store.resolveDir('claude', s.name), platform);
    dirCount.set(k, (dirCount.get(k) || 0) + 1);
    if (!owners.has(k)) owners.set(k, s.name);
  }
  for (const [k, n] of dirCount) if (n > 1) owners.set(k, '여러 프로필이 공유'); // 이미 여러 프로필이 쓰는 폴더는 누구 이름으로도 건드리지 않는다
  const defDir = path.join(store.home, '.claude');
  if (!owners.has(realOf(defDir, platform))) owners.set(realOf(defDir, platform), '(기본 로그인)');
  const claimed = new Map();
  return items.map(item => {
    const label = item.default ? '(기본 로그인)' : item.name;
    const r = { label, item, action: 'skip', reason: '', dir: null, session: null, notes: [] };
    let dir;
    if (item.default) {
      if (!withDefault) { r.reason = '기본 로그인은 --with-default 일 때만 덮어씀'; return r; }
      dir = defDir;
    } else {
      r.session = sessions.find(s => s.name === item.name) || null;
      if (r.session && r.session.orca && r.session.orca.shared) { r.reason = 'Orca 와 공유 중인 프로필 — Orca 폴더의 로그인은 바꾸지 않음 (Orca 에서 갱신)'; return r; }
      dir = r.session ? (r.session.configDir || store.resolveDir('claude', item.name)) : store.resolveDir('claude', item.name);
      if (r.session && r.session.tokenService && r.session.tokenAlias)
        r.notes.push('연결 토큰이 설정돼 있어, 토큰이 있으면 실행 때 그 토큰이 로그인 파일보다 우선합니다 (lib/runner.js)');
    }
    let st = null; try { st = fs.lstatSync(dir); } catch {}
    if (st && st.isSymbolicLink() && !r.session && !item.default) { r.reason = '새 프로필 폴더 자리가 심볼릭 링크'; return r; }
    if (st && !st.isDirectory() && !st.isSymbolicLink()) { r.reason = '프로필 폴더 자리에 폴더가 아닌 것이 있음'; return r; }
    const real = realOf(dir, platform);
    const owner = owners.get(real);
    if (owner && owner !== (item.default ? '(기본 로그인)' : item.name)) { r.reason = `다른 프로필(${owner})과 같은 폴더`; return r; }
    if (claimed.has(real)) { r.reason = `이번 가져오기의 다른 항목(${claimed.get(real)})과 같은 폴더`; return r; }
    claimed.set(real, label);
    r.dir = st && st.isSymbolicLink() ? real : dir; // 사용자가 연결해 둔 링크 폴더는 실제 위치에 쓴다
    const ex = readExisting(path.join(r.dir, CRED));
    if (ex.skip) { r.reason = ex.skip; return r; }
    const exists = !!(r.session || item.default);
    if (ex.none) { r.action = exists ? 'update' : 'new'; if (exists) r.notes.push('기존 로그인 파일이 없어 새로 만듦'); }
    else {
      if (ex.data.equals(item.data)) { r.reason = '이미 같은 로그인'; return r; }
      if (!force && ex.exp != null && (item.expiresAt == null || ex.exp > item.expiresAt)) { r.reason = '기존 로그인의 만료가 더 늦음(더 최신) — 덮으려면 --force'; return r; }
      r.action = exists ? 'update' : 'new'; // 등록 안 된 폴더에 이미 파일이 있어도 프로필 등록은 필요
    }
    if (platform === 'linux') { try { if (require('./voidBrowserLink').sessionInUse(r.dir, 'CLAUDE_CONFIG_DIR')) r.notes.push('이 폴더를 쓰는 claude 가 실행 중일 수 있음 — 끝난 뒤 다시 실행하세요'); } catch {} }
    return r;
  });
}

// 같은 폴더에 0600 임시 파일 → rename. 이전 파일은 0600 백업 1개만 남긴다.
function writeFileAtomic(real, data, hadOld) {
  const dir = path.dirname(real), sfx = crypto.randomBytes(6).toString('hex');
  const put = (dest, buf) => {
    const tmp = `${dest}.void-tmp-${sfx}`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, buf); fs.fsyncSync(fd); } catch (e) { try { fs.closeSync(fd); } catch {} try { fs.unlinkSync(tmp); } catch {} throw e; }
    fs.closeSync(fd);
    return tmp;
  };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let tmp, btmp;
  try {
    tmp = put(real, data);
    if (hadOld) { btmp = put(real + '.void-bak', fs.readFileSync(real)); fs.renameSync(btmp, real + '.void-bak'); btmp = null; }
    fs.renameSync(tmp, real); tmp = null;
  } finally {
    for (const t of [tmp, btmp]) if (t) try { fs.unlinkSync(t); } catch {}
  }
}

function fmtNow() { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; }

// 계획의 new/update 만 적용. 반환 [{label, status:'created'|'updated'|'skipped'|'failed', reason}]
function apply(pl, store = defaultStore()) {
  return pl.map(r => {
    if (r.action === 'skip') return { label: r.label, status: 'skipped', reason: r.reason };
    try {
      const real = path.join(r.dir, CRED);
      const existed = fs.existsSync(real);
      writeFileAtomic(real, r.item.data, existed);
      if (r.action === 'new') store.save({ name: r.item.name, toolCommand: 'claude', configDir: r.dir, created_at: fmtNow() }); // 기존 프로필 생성 경로와 같은 레코드
      return { label: r.label, status: r.action === 'new' ? 'created' : 'updated', reason: '' };
    } catch (e) { return { label: r.label, status: 'failed', reason: '쓰기 실패 (' + (e.code || 'error') + ')' }; }
  });
}

const KO = { new: '신규', update: '갱신', skip: '건너뜀' };
function printPlan(pl, log) {
  for (const r of pl) {
    log(`  ${KO[r.action]}  ${r.label}${r.reason ? ' — ' + r.reason : ''}`);
    for (const n of r.notes) log(`      · ${n}`);
  }
}
function printResults(res, log) {
  for (const r of res) log(`  ${{ created: '신규', updated: '갱신', skipped: '건너뜀', failed: '실패', declined: '취소' }[r.status] || r.status}  ${r.label}${r.reason ? ' — ' + r.reason : ''}`);
}
const MAC_NOTE = 'macOS 참고: Claude 가 로그인을 키체인에 저장하는 환경이면 파일을 써도 적용되지 않을 수 있습니다(미확인). 안 되면 해당 프로필에서 /login 을 다시 하세요.';

// 계획 → 표시 → 확인 → 적용. import 와 sync 수신이 공유한다. 반환 결과 배열(취소면 모두 declined).
async function runImport(items, { store = defaultStore(), io, log = console.log, yes = false, withDefault = false, force = false } = {}) {
  const pl = plan(items, { store, withDefault, force });
  log('반영 계획:'); printPlan(pl, log);
  const todo = pl.filter(r => r.action !== 'skip');
  if (!todo.length) { log('반영할 항목이 없습니다.'); return pl.map(r => ({ label: r.label, status: 'skipped', reason: r.reason })); }
  if (!yes && !(await io.confirm(`신규/갱신 ${todo.length}건을 반영합니다. 계속? [y/N] `))) {
    log('취소했습니다. 아무것도 바꾸지 않았습니다.');
    return pl.map(r => ({ label: r.label, status: 'declined', reason: '' }));
  }
  const res = apply(pl, store);
  log('결과:'); printResults(res, log);
  if (res.some(r => r.status === 'created' || r.status === 'updated')) {
    if (store.platform === 'darwin') log(MAC_NOTE);
    log('경고: ' + DEFAULT_NOTE);
  }
  return res;
}

// ── 터미널 입력 (TTY 전용: 파이프/비대화형은 거부) ─────────────
function ttyIo() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('대화형 터미널(TTY)에서만 실행할 수 있습니다. 파이프나 자동 실행으로는 확인 단계를 거칠 수 없습니다.');
  let cur = null;
  const ask = (q, hidden) => new Promise((res, rej) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let done = false; cur = rl;
    if (hidden) rl._writeToOutput = (t) => { if (t.includes(q)) process.stdout.write(t); };
    rl.on('close', () => { if (cur === rl) cur = null; if (!done) rej(new Error('취소됨')); });
    rl.question(q, a => { done = true; rl.close(); if (hidden) process.stdout.write('\n'); res(a); });
  });
  return { ask: (q) => ask(q, false), askSecret: (q) => ask(q, true), confirm: async (q) => /^y(es)?$/i.test((await ask(q, false)).trim()), cancel: () => { if (cur) cur.close(); } };
}

async function cli(rest, opts = {}) {
  const log = opts.log || console.log;
  if (rest.includes('--help') || rest.includes('-h') || !rest.length || rest[0] === 'help') { log(HELP); return 0; }
  const files = [], f = { yes: false, force: false, withDefault: false };
  for (const a of rest) {
    if (a === '--yes') f.yes = true; else if (a === '--force') f.force = true; else if (a === '--with-default') f.withDefault = true;
    else if (a.startsWith('-')) throw new Error(`알 수 없는 옵션: ${a} (void import --help)`); else files.push(a);
  }
  if (files.length !== 1) throw new Error('사용법: void import <zip> [--yes] [--force] [--with-default]');
  const store = opts.store || defaultStore();
  const st = fs.statSync(files[0]);
  if (!st.isFile() || st.size > LIM.zip) throw new Error('zip 파일이 아니거나 너무 큽니다.');
  const items = parseArchive(fs.readFileSync(files[0])); // 여기서 틀리면 아무것도 쓰지 않고 끝
  const io = opts.io || (f.yes ? null : ttyIo());
  await runImport(items, { store, io, log, ...f });
  return 0;
}

module.exports = { cli, readZip, parseArchive, checkCred, checkItems, plan, apply, runImport, ttyIo, writeFileAtomic, LIM, HELP };
