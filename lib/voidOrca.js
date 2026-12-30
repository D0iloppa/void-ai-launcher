'use strict';
// void orca pull|push|status — 같은 컴퓨터의 Orca(멀티 에이전트 IDE) Claude 계정과 로그인을 "파일 하나로" 공유한다.
// 토큰 사본을 만들지 않는 것이 핵심: 공유 프로필의 configDir 은 Orca 가 알려준 계정 폴더(home)를 그대로 가리킨다.
// 사람이 치는 CLI 전용(MCP/자동 경로 없음). 이메일은 status 와 push 의 '따로 로그인' 안내에서만 출력하고, 토큰/로그인 파일 내용은 어디에도 출력하지 않는다.
// Orca 쪽은 정식 명령(`orca account list|add`)만 쓰고, Orca 내부 파일을 직접 고치지 않는다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { defaultStore, CRED } = require('./voidExport');
const { checkCred, ttyIo } = require('./voidImport');

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/; // lib/sessions.js 세션명 규칙과 동일

const HELP = [
  'void orca — 이 컴퓨터의 Orca Claude 계정과 로그인 파일 하나를 함께 씁니다(사본을 만들지 않음).',
  '',
  '사용법:',
  '  void orca status               양쪽 계정 대응표 (공유 중 / 따로 로그인 / Orca에만 / void에만). 이메일 표시',
  '  void orca pull [계정...]       Orca → void: Orca 계정마다 void 프로필을 만들고 configDir 을 Orca 폴더로 둠. 로그인 파일은 복사하지 않음',
  '  void orca push [프로필...]     void → Orca: Orca 에 없는 계정만 정식 `orca account add` 로 추가하고, 그 프로필이 Orca 폴더를 쓰게 바꿈',
  '',
  '  - pull/push 는 계획을 보여 주고 y/N 으로 확인합니다. 대화형 터미널(TTY)에서만 실행됩니다.',
  '  - 이미 있는 계정(같은 폴더, 또는 같은 이메일+조직으로 로그인된 프로필)은 건너뜁니다. 이름만으로 판단하지 않습니다.',
  '  - Orca CLI 는 ORCA_CLI_COMMAND 환경변수, 없으면 PATH 의 `orca` 입니다.',
  '',
  '공유 프로필의 성질:',
  '  - 대화 기록(projects/history/skills 등)은 Orca 폴더 안 링크로 기본 ~/.claude 와 공유됩니다.',
  '  - Orca 에서 그 계정을 지우면 이 프로필도 로그인이 풀립니다.',
  '  - void 에서 지워도(등록 해제/완전 삭제) Orca 폴더는 지우지 않고 등록만 해제합니다. 폴더째 동기화·로그인 갱신·import 도 Orca 폴더는 건드리지 않습니다.',
  '  - push 는 실행 중인 세션이나 대화 기록이 있는 프로필을 전환하지 않습니다(로그아웃되거나 기록이 안 보이게 되므로).',
  '    대신 그 계정으로 Orca 에 따로 로그인할지 묻습니다. 브라우저 로그인만 하며 void 프로필은 바꾸지 않습니다.',
  '',
  'push 는 Linux/macOS 만 지원합니다(Windows 는 미지원). macOS 에서 로그인이 키체인에 있으면 파일이 없어 push 는 건너뜁니다(미확인).',
].join('\n');

// ── 공용 ────────────────────────────────────────────────────
const isShared = (s) => !!(s && s.orca && s.orca.shared === true);
const realOf = (d, platform = process.platform) => { let r = d; try { r = fs.realpathSync(d); } catch {} return platform === 'win32' ? r.toLowerCase() : r; };
const fmtNow = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const isClaude = (s) => (s.toolCommand || 'claude') === 'claude';

// 프로필 폴더의 .claude.json oauthAccount 에서 이메일/조직만 읽는다(그 외 필드·토큰은 읽어도 쓰지 않음).
function identityOf(dir) {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')).oauthAccount;
    if (a && typeof a.emailAddress === 'string' && a.emailAddress) return { email: a.emailAddress.toLowerCase(), org: typeof a.organizationUuid === 'string' ? a.organizationUuid : '', meta: a };
  } catch {}
  return null;
}
const accId = (a) => ({ email: a.email.toLowerCase(), org: a.organizationUuid || '' });
const sameId = (x, y) => !!(x && y && x.email === y.email && x.org === y.org);

// ── Orca CLI ────────────────────────────────────────────────
function defaultRun(args, { env, interactive } = {}) {
  const cmd = process.env.ORCA_CLI_COMMAND || 'orca';
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: interactive ? 0 : 120000, windowsHide: true, shell: process.platform === 'win32', env: env || process.env, stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
  return { status: r.status, stdout: r.stdout || '', error: r.error };
}

function listAccounts(run) {
  const cmd = process.env.ORCA_CLI_COMMAND || 'orca';
  const r = run(['account', 'list', '--agent', 'claude', '--json']);
  if (r.error) throw new Error(r.error.code === 'ENOENT' ? `Orca CLI(${cmd})를 찾을 수 없습니다. Orca 를 설치했는지 확인하고, 필요하면 ORCA_CLI_COMMAND 에 경로를 지정하세요.` : 'Orca CLI 를 실행하지 못했습니다 (' + (r.error.code || 'error') + ').');
  if (r.status !== 0) throw new Error(`Orca CLI 가 실패했습니다 (exit ${r.status}). Orca 가 실행 중인지, 이 버전이 'account list --json' 을 지원하는지 확인하세요.`);
  let j; try { j = JSON.parse(r.stdout); } catch { throw new Error('Orca CLI 출력이 JSON 이 아닙니다. 이 Orca 버전과 호환되지 않을 수 있습니다.'); }
  const arr = j && j.result && j.result.accounts;
  if (!Array.isArray(arr) || arr.some(a => !a || typeof a.id !== 'string' || typeof a.email !== 'string' || typeof a.home !== 'string' || !a.home))
    throw new Error('Orca CLI 출력 형식이 예상과 다릅니다(result.accounts[] 의 id/email/home). 이 Orca 버전과 호환되지 않을 수 있습니다.');
  return arr;
}

// 폴더째 동기화가 name/tool 의 localDir 을 교체(rename)하려 할 때, Orca 공유 프로필과 이름 또는 폴더(realpath)가 겹치면 그 프로필을 돌려준다.
function sharedConflict(sessions, name, tool, localDir) {
  const lr = realOf(localDir);
  return sessions.find(x => isShared(x) && ((x.name === name && (x.toolCommand || 'claude') === tool) || (x.configDir && realOf(x.configDir) === lr))) || null;
}

// ── 대응 계산 (status/pull/push 공용) ────────────────────────
// 반환 {rows:[{account, state:'shared'|'separate'|'orca-only', profile}], voidOnly:[session]}
function pair(accounts, store) {
  const sessions = store.sessions().filter(isClaude).map(s => {
    const dir = s.configDir || store.resolveDir('claude', s.name);
    return { s, real: realOf(dir, store.platform), id: identityOf(dir) };
  });
  const used = new Set();
  const rows = accounts.map(a => {
    const real = realOf(a.home, store.platform);
    let m = sessions.find(p => p.real === real);
    if (m) { used.add(m.s.name); return { account: a, state: 'shared', profile: m.s.name }; }
    m = sessions.find(p => sameId(p.id, accId(a)));
    if (m) { used.add(m.s.name); return { account: a, state: 'separate', profile: m.s.name }; }
    return { account: a, state: 'orca-only', profile: null };
  });
  return { rows, voidOnly: sessions.filter(p => !used.has(p.s.name)).map(p => p.s) };
}

// ── pull ────────────────────────────────────────────────────
function candidateName(a, taken) {
  const clean = (t) => String(t || '').replace(/[^a-zA-Z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  const local = (t) => String(t || '').split('@')[0];
  let base = clean(a.displayName ? local(a.displayName) : local(a.email)) || clean(local(a.email)) || 'orca';
  if (!NAME_RE.test(base)) base = 'orca';
  let out = base;
  for (let i = 2; taken.has(out.toLowerCase()); i++) out = `${base}-${i}`;
  taken.add(out.toLowerCase());
  return out;
}

function planPull(accounts, store, only) {
  const { rows } = pair(accounts, store);
  const taken = new Set(store.sessions().map(s => String(s.name).toLowerCase()));
  return rows.filter(r => !only.length || only.some(n => [r.account.email, r.account.displayName, r.account.id].some(v => v && String(v).toLowerCase() === n.toLowerCase())))
    .map(r => {
      const a = r.account;
      const name = candidateName(a, r.state === 'orca-only' ? taken : new Set()); // 건너뛸 계정은 번호를 붙이지 않는다
      const it = { account: a, label: name, name, action: 'new', reason: '', notes: [] };
      if (r.state === 'shared') { it.action = 'skip'; it.reason = `이미 프로필 '${r.profile}' 이(가) 이 Orca 폴더를 씀`; }
      else if (r.state === 'separate') { it.action = 'skip'; it.reason = `프로필 '${r.profile}' 과(와) 같은 계정(따로 로그인돼 있음)`; }
      else if (!fs.existsSync(a.home)) { it.action = 'skip'; it.reason = 'Orca 계정 폴더가 없음'; }
      else if (a.needsSignIn) it.notes.push('Orca 에서도 로그인이 필요한 상태(needsSignIn) — Orca 에서 먼저 로그인하세요');
      return it;
    });
}

function applyPull(pl, store) {
  return pl.map(it => {
    if (it.action === 'skip') return { label: it.label, status: 'skipped', reason: it.reason };
    try { store.save({ name: it.name, toolCommand: 'claude', configDir: it.account.home, created_at: fmtNow(), orca: { shared: true, accountId: it.account.id } }); return { label: it.label, status: 'created', reason: '' }; }
    catch (e) { return { label: it.label, status: 'failed', reason: '등록 실패 (' + (e.code || 'error') + ')' }; }
  });
}

const SHARE_NOTES = [
  '로그인 파일은 복사하지 않습니다. 프로필의 폴더(configDir)가 Orca 가 알려 준 계정 폴더를 그대로 가리킵니다.',
  '대화 기록(projects/history/skills 등)은 Orca 폴더 안 링크를 따라 기본 ~/.claude 와 공유됩니다.',
  'Orca 에서 이 계정을 지우면 이 프로필도 로그인이 풀립니다. void 에서 지우면 Orca 폴더는 남기고 등록만 해제합니다.',
  'macOS 에서 로그인이 키체인에 있는 환경이면 폴더만 가리켜서는 적용되지 않을 수 있습니다(미확인).',
];
const KO = { new: '신규', skip: '건너뜀', created: '신규', skipped: '건너뜀', failed: '실패', declined: '취소', moved: '공유로 전환', login: '따로 로그인', added: 'Orca 로그인' };
const line = (r) => `  ${KO[r.action || r.status]}  ${r.label}${r.reason ? ' — ' + r.reason : ''}`;

async function pull(only, { run, store, io, log }) {
  const pl = planPull(listAccounts(run), store, only);
  if (only.length && !pl.length) throw new Error('지정한 Orca 계정을 찾지 못했습니다 (void orca status 로 확인).');
  log('가져오기 계획 (Orca → void):');
  for (const it of pl) { log(line(it)); for (const n of it.notes) log('      · ' + n); }
  const todo = pl.filter(i => i.action === 'new');
  if (!todo.length) { log('만들 프로필이 없습니다.'); return pl.map(i => ({ label: i.label, status: 'skipped', reason: i.reason })); }
  for (const n of SHARE_NOTES) log('  ※ ' + n);
  if (!(await io.confirm(`프로필 ${todo.length}개를 만듭니다. 계속? [y/N] `))) { log('취소했습니다. 아무것도 바꾸지 않았습니다.'); return pl.map(i => ({ label: i.label, status: 'declined', reason: '' })); }
  const res = applyPull(pl, store);
  log('결과:'); res.forEach(r => log(line(r)));
  return res;
}

// ── push ────────────────────────────────────────────────────
// 선택: 후보 B (프로필 configDir 을 Orca 폴더로 변경). 후보 A(로그인 파일 심볼릭 링크)는 Claude 가 갱신 때 링크를 따라 쓰는지
// 설치된 바이너리로 확인되지 않아 쓰지 않는다(근거: CLAUDE.md 의 void orca 항목).
// 전환하면 configDir 이 바뀌므로, 실행 중인 세션은 로그아웃되고 기존 대화 기록은 목록에서 사라진다. 둘 중 하나라도 해당하면 전환하지 않고 '따로 로그인'(loginOne)을 제안한다.
function pushBlocker(dir, store) {
  if (store.platform === 'linux' && require('./voidBrowserLink').sessionInUse(dir, 'CLAUDE_CONFIG_DIR')) return '이 프로필로 실행 중인 claude 가 있음 — 전환하면 그 세션이 로그아웃됨';
  const root = path.join(dir, 'projects');
  let subs = []; try { subs = fs.readdirSync(root); } catch (e) { if (e.code !== 'ENOENT') return '대화 기록을 확인하지 못함'; }
  const has = subs.some(d => { try { return fs.readdirSync(path.join(root, d)).some(f => f.endsWith('.jsonl')); } catch (e) { return e.code !== 'ENOTDIR'; } }); // 못 읽으면 있다고 본다
  return has ? '이 프로필에 대화 기록이 있음 — 전환하면 void 에서 보이지 않게 됨' : '';
}

function planPush(accounts, store, only) {
  const { rows } = pair(accounts, store);
  const all = store.sessions().filter(isClaude);
  const pick = only.length ? [...new Set(only)] : all.map(s => s.name);
  const claimed = new Set();
  return pick.map(name => {
    const s = all.find(x => x.name === name);
    const it = { session: s, label: name, action: 'skip', reason: '', notes: [], dir: null, src: null, id: null };
    if (!s) { it.reason = '등록되지 않은 claude 프로필'; return it; }
    it.dir = s.configDir || store.resolveDir('claude', s.name);
    if (isShared(s)) { it.reason = '이미 Orca 폴더를 공유 중'; return it; }
    const f = path.join(it.dir, CRED);
    let st = null; try { st = fs.lstatSync(f); } catch {}
    if (!st) { it.reason = store.platform === 'darwin' ? '로그인 파일이 없음 — macOS 는 로그인이 키체인에 있을 수 있어 지원하지 않음' : '로그인 파일(.credentials.json)이 없음'; return it; }
    if (st.isSymbolicLink() || !st.isFile()) { it.reason = '로그인 파일이 심볼릭 링크이거나 일반 파일이 아님 — 건드리지 않음'; return it; }
    try { checkCred(fs.readFileSync(f)); } catch { it.reason = '로그인 파일 형식이 올바르지 않음'; return it; }
    const id = identityOf(it.dir);
    if (!id) { it.reason = '이 프로필의 계정 정보(.claude.json oauthAccount)가 없음 — 한 번 실행해 로그인한 뒤 다시 시도'; return it; }
    const hit = rows.find(r => sameId(accId(r.account), id));
    if (hit) { it.reason = 'Orca 에 이미 있음' + (hit.state === 'shared' ? `(프로필 '${hit.profile}' 이(가) 공유 중)` : ''); return it; }
    const key = `${id.email}\n${id.org}`;
    if (claimed.has(key)) { it.reason = '이번 실행의 다른 프로필과 같은 계정'; return it; }
    claimed.add(key);
    it.src = f; it.id = id;
    const block = pushBlocker(it.dir, store);
    if (block) { it.action = 'login'; it.reason = block; return it; }
    it.action = 'new';
    if (s.tokenService && s.tokenAlias) it.notes.push('연결 토큰이 설정돼 있어, 실행 때 그 토큰이 로그인 파일보다 우선합니다 (lib/runner.js)');
    return it;
  });
}

// 임시 `claude` 대역: Orca 가 `claude auth login`(CLAUDE_CONFIG_DIR=<새 Orca 폴더>)을 돌릴 때 이 프로필의 로그인 파일을 그 폴더에 놓는다.
// 0700 임시 폴더에만 두고 등록이 끝나면 지운다. 토큰은 인자/환경변수/로그에 넣지 않는다(파일에는 경로와 계정 메타만 박는다).
const STUB_JS = (c) => `'use strict';
const fs=require('fs'),path=require('path');const C=${JSON.stringify(c)};
const [a,b]=process.argv.slice(2);
if(a==='--version'){console.log('0.0.0 (void-orca stub)');process.exit(0);}
if(a==='auth'&&b==='login'){
  const dir=process.env.CLAUDE_CONFIG_DIR;if(!dir){process.exit(2);}
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const fd=fs.openSync(path.join(dir,'.credentials.json'),'wx',0o600);
  try{fs.writeFileSync(fd,fs.readFileSync(C.src));}finally{fs.closeSync(fd);}
  fs.writeFileSync(path.join(dir,'.claude.json'),JSON.stringify({oauthAccount:C.meta}),{mode:0o600});
  process.exit(0);
}
process.exit(1);
`;
const live = new Set();
process.on('exit', () => { for (const d of live) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} });

function makeStub(it) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'void-orca-'));
  live.add(dir); fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'stub.js'), STUB_JS({ src: it.src, meta: it.id.meta }), { mode: 0o600 });
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\nexec ${q(process.execPath)} ${q(path.join(dir, 'stub.js'))} "$@"\n`, { mode: 0o700 });
  return dir;
}
const dropStub = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} live.delete(d); };

function pushOne(it, { run, store }) {
  const fail = (reason) => ({ label: it.label, status: 'failed', reason });
  let tmp = null;
  try {
    const before = listAccounts(run), ids = new Set(before.map(a => a.id));
    if (before.some(a => sameId(accId(a), it.id))) return { label: it.label, status: 'skipped', reason: 'Orca 에 이미 있음' };
    const block = pushBlocker(it.dir, store); // 확인을 기다리는 동안 세션이 시작됐을 수 있다
    if (block) return { label: it.label, status: 'skipped', reason: block };
    tmp = makeStub(it);
    const add = run(['account', 'add', '--agent', 'claude'], { env: { ...process.env, PATH: tmp + path.delimiter + (process.env.PATH || '') } });
    dropStub(tmp); tmp = null; // 대역(계정 메타 포함)은 등록이 끝나는 즉시 지운다
    if (add.error || add.status !== 0) return fail('Orca 계정 추가 실패' + (add.status != null ? ` (exit ${add.status})` : '') + ' — void 쪽은 바뀌지 않음');
    const note = ' — Orca 에는 계정이 추가됐을 수 있음(원하지 않으면 Orca 에서 삭제). void 쪽은 바뀌지 않음';
    const made = listAccounts(run).filter(a => !ids.has(a.id) && sameId(accId(a), it.id));
    if (made.length !== 1) return fail('Orca 에서 새 계정을 확인하지 못함' + note);
    const home = made[0].home;
    let same = false; try { same = fs.readFileSync(path.join(home, CRED)).equals(fs.readFileSync(it.src)); } catch {}
    if (!same) return fail('Orca 폴더에 로그인 파일이 기록되지 않음' + note);
    // Orca 쪽 로그인 파일이 확인됨 → void 프로필을 Orca 폴더로 전환. 저장이 실패하면 void 는 그대로고 로그인 파일도 그대로다.
    try { store.save({ ...it.session, configDir: home, orca: { shared: true, accountId: made[0].id, previousConfigDir: it.dir } }); }
    catch (e) { return fail('프로필 저장 실패 (' + (e.code || 'error') + ')' + note); }
    // 같은 로그인 사본이 두 곳에 남지 않게 이전 폴더의 로그인 파일만 지운다(대화 기록 등 나머지는 그대로).
    let left = '';
    try { fs.unlinkSync(it.src); } catch { left = `주의: 이전 폴더의 로그인 파일을 지우지 못해 사본이 남아 있음 (${it.src})`; }
    return { label: it.label, status: 'moved', reason: left };
  } catch (e) {
    return fail(e.message);
  } finally {
    if (tmp) dropStub(tmp);
  }
}

// 전환할 수 없는 프로필: Orca 에 새로 로그인만 한다. void 프로필·로그인 파일은 읽지도 바꾸지도 않는다.
function loginOne(it, { run }) {
  const out = (status, reason) => ({ label: it.label, status, reason });
  try {
    const before = listAccounts(run), ids = new Set(before.map(a => a.id));
    if (before.some(a => sameId(accId(a), it.id))) return out('skipped', 'Orca 에 이미 있음');
    const add = run(['account', 'add', '--agent', 'claude'], { interactive: true });
    const made = listAccounts(run).filter(a => !ids.has(a.id));
    if (made.some(a => sameId(accId(a), it.id))) return out('added', 'void 프로필은 그대로');
    if (made.length) return out('failed', '다른 계정(또는 다른 조직)으로 로그인됨 — Orca 에 그 계정이 추가됐으니 원하지 않으면 Orca 에서 삭제하고 다시 시도하세요');
    return out('failed', 'Orca 에 계정이 추가되지 않음' + (add.status ? ` (exit ${add.status})` : '') + ' — 로그인을 취소했거나, 이미 Orca 에 있는 다른 계정으로 로그인했을 수 있음. void 프로필은 그대로');
  } catch (e) { return out('failed', e.message); }
}

async function push(only, { run, store, io, log }) {
  if (store.platform === 'win32') throw new Error('void orca push 는 Windows 에서 지원하지 않습니다(Orca 가 임시 claude 대역을 찾는지 미확인). pull/status 는 사용할 수 있습니다.');
  const pl = planPush(listAccounts(run), store, only);
  if (!pl.length) { log('보낼 프로필이 없습니다.'); return []; }
  log('보내기 계획 (void → Orca):');
  for (const it of pl) {
    log(line(it)); for (const n of it.notes) log('      · ' + n);
  }
  const todo = pl.filter(i => i.action === 'new'), logins = pl.filter(i => i.action === 'login');
  if (!todo.length && !logins.length) { log('추가할 계정이 없습니다.'); return pl.map(i => ({ label: i.label, status: 'skipped', reason: i.reason })); }
  const done = new Map();
  if (todo.length) {
    log('  ※ 바뀌는 점(각 "신규" 프로필마다):');
    log('     1) 정식 명령 `orca account add --agent claude` 로 Orca 에 계정을 추가합니다(임시 claude 대역이 이 프로필의 로그인 파일을 Orca 폴더에 놓음).');
    log('     2) 프로필의 configDir 이 새 Orca 폴더로 바뀌고, 이전 폴더의 로그인 파일은 지웁니다(같은 로그인 사본을 두 곳에 두지 않기 위해). 이전 폴더의 나머지는 그대로입니다.');
    log('     3) 앞으로 이 프로필에서는 Orca 폴더가 링크하는 기본 ~/.claude 대화 기록이 보입니다.');
    log('     4) 되돌리려면: Orca 폴더의 .credentials.json 을 이전 폴더로 복사하고 sessions.json 의 configDir 을 이전 폴더로 되돌리세요(orca.previousConfigDir 에 기록됨).');
    log('     5) ' + SHARE_NOTES[2]);
    const yes = await io.confirm(`Orca 에 ${todo.length}개 계정을 추가하고 프로필을 전환합니다. 계속? [y/N] `);
    for (const it of todo) done.set(it, yes ? pushOne(it, { run, store }) : { label: it.label, status: 'declined', reason: '' });
  }
  if (logins.length) log("  ※ '따로 로그인' 프로필은 전환하지 않습니다. Orca 에 브라우저로 한 번 로그인하며, void 프로필의 폴더·대화 기록·실행 중인 세션은 그대로입니다.");
  for (const it of logins) {
    log(`  ${it.label}: 브라우저에서 ${it.id.email}${it.id.meta.organizationName ? ` (조직: ${it.id.meta.organizationName})` : ''} 계정으로 로그인하세요. 브라우저에 다른 계정이 로그인돼 있으면 시크릿 창을 쓰세요.`);
    const yes = await io.confirm(`'${it.label}' 을(를) Orca 에서도 로그인할까요? [y/N] `);
    done.set(it, yes ? loginOne(it, { run }) : { label: it.label, status: 'declined', reason: '' });
  }
  const res = pl.map(it => done.get(it) || { label: it.label, status: 'skipped', reason: it.reason });
  log('결과:'); res.forEach(r => log(line(r)));
  return res;
}

// ── status ──────────────────────────────────────────────────
const STATE_KO = { shared: '공유 중', separate: '따로 로그인', 'orca-only': 'Orca에만', 'void-only': 'void에만' };
function status({ run, store, log }) {
  const { rows, voidOnly } = pair(listAccounts(run), store);
  const out = rows.map(r => [STATE_KO[r.state], r.account.email + (r.account.displayName ? ` (${r.account.displayName})` : '') + (r.account.needsSignIn ? ' [Orca 로그인 필요]' : ''), r.profile || '-'])
    .concat(voidOnly.map(s => [STATE_KO['void-only'], '-', s.name]));
  if (!out.length) { log('계정이 없습니다.'); return out; }
  const head = ['상태', 'Orca 계정', 'void 프로필'];
  const w = [0, 1, 2].map(i => Math.max(...[head, ...out].map(r => [...r[i]].length)));
  const fmt = (r) => r.map((c, i) => c + ' '.repeat(w[i] - [...c].length)).join('  ').trimEnd();
  log(fmt(head)); out.forEach(r => log(fmt(r)));
  return out;
}

async function cli(rest, opts = {}) {
  const log = opts.log || console.log;
  if (!rest.length || rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') { log(HELP); return 0; }
  const [sub, ...args] = rest;
  if (!['pull', 'push', 'status'].includes(sub)) throw new Error(`알 수 없는 하위 명령: ${sub} (void orca --help)`);
  const bad = args.find(a => a.startsWith('-')); if (bad) throw new Error(`알 수 없는 옵션: ${bad} (void orca --help)`);
  if (sub === 'status' && args.length) throw new Error('사용법: void orca status');
  const io = sub === 'status' ? null : (opts.io || ttyIo()); // 비대화형이면 여기서 거부 — Orca 를 부르기 전
  const ctx = { run: opts.run || defaultRun, store: opts.store || defaultStore(), io, log };
  if (sub === 'status') status(ctx); else if (sub === 'pull') await pull(args, ctx); else await push(args, ctx);
  return 0;
}

module.exports = { cli, defaultRun, isShared, sharedConflict, pair, planPull, planPush, candidateName, identityOf, listAccounts, pull, push, status, HELP };
