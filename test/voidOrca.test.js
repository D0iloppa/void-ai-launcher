'use strict';
// void orca — 임시 HOME/TMPDIR 과 가짜 orca·가짜 로그인 파일만 쓴다. 실제 Orca/~/.claude* 는 열지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const O = require('../lib/voidOrca');
const I = require('../lib/voidImport');
const { purgeConfigDir } = require('../lib/sessions');
const { renewAuth } = require('../lib/voidBrowserLink');
const { shouldEnsureDaemon } = require('../lib/voidDaemon');

const POSIX = process.platform !== 'win32';
const LAUNCHER = path.join(__dirname, '..', 'launcher.js');
const TOK = 'SECRET-TOK-9';
const cred = (tok = TOK) => Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: tok, refreshToken: 'R-' + tok, expiresAt: 4e12 } }));

// 가짜 orca: FAKE_STATE(json 파일)에 계정을 두고 list/add 만 흉내 낸다. add 는 Orca 처럼 새 폴더를 만들고
// PATH 의 `claude auth login` 을 CLAUDE_CONFIG_DIR=<폴더> 로 돌린 뒤 .claude.json 의 oauthAccount 로 등록하며, 같은 이메일+조직이면 거부하고 폴더를 지운다.
const FAKE = `
const fs=require('fs'),path=require('path'),cp=require('child_process');
const S=process.env.FAKE_STATE,st=JSON.parse(fs.readFileSync(S));const save=()=>fs.writeFileSync(S,JSON.stringify(st));
const a=process.argv.slice(2);st.calls=(st.calls||[]);st.calls.push(a.join(' '));
if(a[0]==='account'&&a[1]==='list'){save();if(process.env.FAKE_MODE==='badjson'){console.log('not json');process.exit(0);}
  if(process.env.FAKE_MODE==='shape'){console.log(JSON.stringify({result:{accounts:[{id:1}]}}));process.exit(0);}
  console.log(JSON.stringify({ok:true,result:{accounts:st.accounts,systemDefaultEmail:null}}));process.exit(0);}
if(a[0]==='account'&&a[1]==='add'){
  if(process.env.FAKE_MODE==='addfail'){save();process.exit(1);}
  const home=path.join(st.root,'acct-'+(st.accounts.length+1));fs.mkdirSync(home,{recursive:true});
  const r=cp.spawnSync('claude',['auth','login'],{env:{...process.env,CLAUDE_CONFIG_DIR:home},stdio:'ignore'});
  if(r.status!==0){fs.rmSync(home,{recursive:true,force:true});save();process.exit(1);}
  const o=JSON.parse(fs.readFileSync(path.join(home,'.claude.json'))).oauthAccount;
  if(st.accounts.some(x=>x.email===o.emailAddress&&(x.organizationUuid||'')===(o.organizationUuid||''))){fs.rmSync(home,{recursive:true,force:true});save();console.error('This Claude account is already added.');process.exit(1);}
  if(process.env.FAKE_MODE==='nolist'){save();process.exit(0);}
  if(process.env.FAKE_MODE==='nocred'){fs.rmSync(path.join(home,'.credentials.json'));}
  st.accounts.push({id:'id-'+(st.accounts.length+1),email:o.emailAddress,organizationUuid:o.organizationUuid,organizationName:o.organizationName,home});save();process.exit(0);}
save();process.exit(2);
`;

function mkEnv(accounts = [], sessions = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vorca-'));
  const tmpdir = path.join(root, 'tmp'); fs.mkdirSync(tmpdir);
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const orcaRoot = path.join(root, 'orca'); fs.mkdirSync(orcaRoot);
  const fake = path.join(root, 'fake-orca.js'); fs.writeFileSync(fake, FAKE);
  const state = path.join(root, 'state.json');
  const accts = accounts.map((a, i) => {
    const h = path.join(orcaRoot, 'acct-' + (i + 1)); fs.mkdirSync(h, { recursive: true });
    fs.writeFileSync(path.join(h, '.credentials.json'), cred('ORCA-' + i), { mode: 0o600 });
    return { id: 'id-' + (i + 1), organizationUuid: 'org-1', home: h, ...a };
  });
  fs.writeFileSync(state, JSON.stringify({ root: orcaRoot, accounts: accts }));
  let list = [];
  const store = { home, platform: process.platform, sessions: () => list, save: (s) => { if (store.failSave) throw Object.assign(new Error('x'), { code: 'EIO' }); list = list.filter(x => x.name !== s.name).concat([s]); }, resolveDir: (t, n) => path.join(home, `.${t}-${n}`) };
  const addProfile = (name, { c = cred(), email, org = 'org-1', extra = {} } = {}) => {
    const dir = path.join(home, `.claude-${name}`); fs.mkdirSync(path.join(dir, 'projects'), { recursive: true });
    if (c) fs.writeFileSync(path.join(dir, '.credentials.json'), c, { mode: 0o600 });
    if (email) fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email, organizationUuid: org, organizationName: 'Org' }, projects: {} }));
    list.push({ name, toolCommand: 'claude', configDir: dir, ...extra });
    return dir;
  };
  for (const [n, o] of sessions) addProfile(n, o);
  const run = (mode) => (args, o = {}) => { const r = spawnSync(process.execPath, [fake, ...args], { encoding: 'utf8', env: { ...(o.env || process.env), FAKE_STATE: state, TMPDIR: tmpdir, ...(mode ? { FAKE_MODE: mode } : {}) } }); return { status: r.status, stdout: r.stdout, error: r.error }; };
  const out = []; const log = (l) => out.push(l);
  const io = (yes = true) => ({ confirm: async () => yes });
  const calls = () => JSON.parse(fs.readFileSync(state)).calls || [];
  const accountsNow = () => JSON.parse(fs.readFileSync(state)).accounts;
  const leftovers = () => fs.readdirSync(tmpdir);
  const snap = (d) => { const o = {}; (function w(p) { for (const f of fs.readdirSync(p)) { const q = path.join(p, f); fs.lstatSync(q).isDirectory() ? w(q) : o[path.relative(d, q)] = fs.readFileSync(q).toString(); } })(d); return o; };
  return { root, home, store, addProfile, run, out, log, io, calls, accountsNow, leftovers, snap, orcaRoot, accts, text: () => out.join('\n'), done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('이름 규칙: displayName 우선, 이메일은 @ 앞, 특수문자 정리, 충돌은 -2', () => {
  const taken = new Set(['alice']);
  assert.equal(O.candidateName({ displayName: 'Work Team', email: 'x@y.z' }, taken), 'Work-Team');
  assert.equal(O.candidateName({ email: 'alice@example.com' }, taken), 'alice-2');
  assert.equal(O.candidateName({ email: 'alice@example.org' }, taken), 'alice-3');
  assert.equal(O.candidateName({ displayName: '개인 계정', email: 'bob@e.com' }, taken), 'bob'); // 한글만이면 이메일로
  assert.equal(O.candidateName({ displayName: '---', email: '@e.com' }, taken), 'orca');
  assert.equal(O.candidateName({ displayName: 'a@b.com', email: 'q@e.com' }, taken), 'a'); // 이메일 형태 displayName
  assert.match(O.candidateName({ displayName: '-x_y.z', email: 'q@e.com' }, new Set()), /^[a-zA-Z0-9][a-zA-Z0-9-]*$/);
});

test('pull: 폴더가 같거나 같은 이메일+조직이면 건너뜀(이름이 달라도), 다르면 신규. 로그인 파일은 복사하지 않음', async () => {
  const e = mkEnv([{ email: 'a@e.com' }, { email: 'b@e.com' }, { email: 'c@e.com' }, { email: 'd@e.com', organizationUuid: 'org-2' }, { email: 'e@e.com' }]);
  try {
    // p-shared: Orca 1 폴더를 가리킴 / p-login: 따로 로그인(b, 같은 조직) / p-other: 같은 이메일 d 지만 조직이 다름
    e.store.save({ name: 'p-shared', toolCommand: 'claude', configDir: e.accts[0].home });
    e.addProfile('different-name', { c: cred('Z'), email: 'B@E.com' });
    e.addProfile('p-other', { c: cred('Y'), email: 'd@e.com', org: 'org-9' });
    const before = e.snap(e.orcaRoot);
    const res = await O.pull([], { run: e.run(), store: e.store, io: e.io(), log: e.log });
    const by = Object.fromEntries(res.map(r => [r.label, r]));
    assert.equal(res.filter(r => r.status === 'created').length, 3); // c, d(다른 조직), e
    const t = e.text();
    assert.match(t, /이미 프로필 'p-shared'/); assert.match(t, /프로필 'different-name' 과\(와\) 같은 계정/);
    assert.ok(!/@e\.com/i.test(t), '이메일은 status 에서만'); assert.ok(!t.includes(TOK));
    assert.match(t, /Orca 에서 이 계정을 지우면/); assert.match(t, /~\/\.claude 와 공유/);
    const made = e.store.sessions().filter(s => s.orca);
    assert.equal(made.length, 3); // p-shared 는 테스트가 직접 저장한 것(orca 필드 없음)
    for (const s of made) assert.ok(s.orca.shared && fs.existsSync(s.configDir) && s.configDir.startsWith(e.orcaRoot));
    assert.deepEqual(e.snap(e.orcaRoot), before, 'Orca 폴더에는 아무것도 쓰지 않음(복사 없음)');
    assert.ok(!fs.readdirSync(e.home).some(f => f.startsWith('.claude-c') || f.startsWith('.claude-e')), 'void 쪽에 새 폴더/로그인 사본 없음');
    assert.deepEqual(e.calls().filter(c => c.includes('add')), []);
  } finally { e.done(); }
});

test('pull: 취소하면 아무것도 바꾸지 않음 / 이름 인자로 일부만', async () => {
  const e = mkEnv([{ email: 'a@e.com' }, { email: 'b@e.com' }]);
  try {
    await O.pull([], { run: e.run(), store: e.store, io: e.io(false), log: e.log });
    assert.equal(e.store.sessions().length, 0);
    await O.pull(['b@e.com'], { run: e.run(), store: e.store, io: e.io(), log: e.log });
    assert.deepEqual(e.store.sessions().map(s => s.name), ['b']);
    await assert.rejects(O.pull(['nobody@e.com'], { run: e.run(), store: e.store, io: e.io(), log: e.log }), /찾지 못했습니다/);
  } finally { e.done(); }
});

test('Orca CLI 오류: 없음/실패/JSON 아님/형식 다름을 분명히 알림', () => {
  assert.throws(() => O.listAccounts(() => ({ error: Object.assign(new Error('x'), { code: 'ENOENT' }) })), /찾을 수 없습니다.*ORCA_CLI_COMMAND/);
  assert.throws(() => O.listAccounts(() => ({ status: 3, stdout: '' })), /exit 3/);
  const e = mkEnv([{ email: 'a@e.com' }]);
  try {
    assert.throws(() => O.listAccounts(e.run('badjson')), /JSON 이 아닙니다/);
    assert.throws(() => O.listAccounts(e.run('shape')), /형식이 예상과 다릅니다/);
    assert.equal(O.listAccounts(e.run()).length, 1);
  } finally { e.done(); }
});

test('status: 공유 중 / 따로 로그인 / Orca에만 / void에만 — 이메일 표시, 토큰 없음', () => {
  const e = mkEnv([{ email: 'a@e.com', displayName: 'Alpha' }, { email: 'b@e.com' }, { email: 'c@e.com' }]);
  try {
    e.store.save({ name: 'sh', toolCommand: 'claude', configDir: e.accts[0].home });
    e.addProfile('sep', { email: 'b@e.com' });
    e.addProfile('solo', { email: 'z@e.com' });
    O.status({ run: e.run(), store: e.store, log: e.log });
    const t = e.text();
    for (const k of ['공유 중', '따로 로그인', 'Orca에만', 'void에만']) assert.ok(t.includes(k), k);
    assert.match(t, /a@e\.com \(Alpha\)\s+sh/); assert.match(t, /b@e\.com\s+sep/); assert.match(t, /void에만\s+-\s+solo/);
    assert.ok(!t.includes('ORCA-') && !t.includes(TOK) && !t.includes('R-'));
  } finally { e.done(); }
});

test('push 성공: Orca 에 추가, 프로필은 Orca 폴더로 전환, 로그인 사본은 한 곳만, 기록은 이전 폴더에 남고, 임시 대역 삭제', { skip: !POSIX }, async () => {
  const e = mkEnv([{ email: 'a@e.com' }], [['mine', { email: 'new@e.com' }]]);
  try {
    const old = e.store.sessions()[0].configDir, src = path.join(old, '.credentials.json');
    const orig = fs.readFileSync(src);
    fs.writeFileSync(path.join(old, 'notes.txt'), 'history');
    const res = await O.push([], { run: e.run(), store: e.store, io: e.io(), log: e.log });
    assert.equal(res[0].status, 'moved', e.text());
    const now = e.accountsNow(); assert.equal(now.length, 2);
    const s = e.store.sessions()[0];
    assert.equal(s.configDir, now[1].home); assert.equal(s.orca.shared, true); assert.equal(s.orca.previousConfigDir, old);
    assert.ok(fs.readFileSync(path.join(now[1].home, '.credentials.json')).equals(orig));
    assert.ok(!fs.existsSync(src), '이전 폴더에 로그인 사본이 남지 않음');
    assert.equal(fs.readFileSync(path.join(old, 'notes.txt'), 'utf8'), 'history');
    assert.deepEqual(e.leftovers(), [], '임시 claude 대역 폴더 삭제');
    const t = e.text(); assert.ok(!t.includes(TOK) && !t.includes('R-')); assert.ok(!/@e\.com/i.test(t));
    assert.match(t, /configDir 이 새 Orca 폴더로 바뀌고/); assert.match(t, /기본 ~\/\.claude 대화 기록이 보입니다/);
    // 다시 실행하면 공유 중이라 건너뜀
    e.out.length = 0;
    const again = await O.push([], { run: e.run(), store: e.store, io: e.io(), log: e.log });
    assert.equal(again[0].status, 'skipped'); assert.equal(e.accountsNow().length, 2);
  } finally { e.done(); }
});

test('push 이미 있음: 같은 이메일+조직이 Orca 에 있으면 add 를 호출하지 않음 (조직이 다르면 추가)', { skip: !POSIX }, async () => {
  const e = mkEnv([{ email: 'a@e.com' }], [['dup', { email: 'a@e.com' }], ['otherorg', { email: 'a@e.com', org: 'org-2' }]]);
  try {
    const res = await O.push(['dup'], { run: e.run(), store: e.store, io: e.io(), log: e.log });
    assert.equal(res[0].status, 'skipped'); assert.match(e.text(), /Orca 에 이미 있음/);
    assert.deepEqual(e.calls().filter(c => c.includes('add')), []);
    assert.equal(e.store.sessions().find(s => s.name === 'dup').orca, undefined);
    const r2 = await O.push(['otherorg'], { run: e.run(), store: e.store, io: e.io(), log: e.log });
    assert.equal(r2[0].status, 'moved');
  } finally { e.done(); }
});

test('push 중간 실패: void 쪽 원상 유지(로그인 파일·프로필), 임시 대역 삭제', { skip: !POSIX }, async () => {
  for (const mode of ['addfail', 'nolist', 'nocred', 'saveerr']) {
    const e = mkEnv([{ email: 'a@e.com' }], [['mine', { email: 'new@e.com' }]]);
    try {
      const prof = e.store.sessions()[0], src = path.join(prof.configDir, '.credentials.json'), orig = fs.readFileSync(src);
      if (mode === 'saveerr') e.store.failSave = true;
      const res = await O.push([], { run: e.run(mode === 'saveerr' ? '' : mode), store: e.store, io: e.io(), log: e.log });
      assert.equal(res[0].status, 'failed', mode + '\n' + e.text());
      assert.ok(fs.readFileSync(src).equals(orig), mode + ': 로그인 파일 유지');
      assert.equal(e.store.sessions()[0].configDir, prof.configDir); assert.equal(e.store.sessions()[0].orca, undefined);
      assert.deepEqual(e.leftovers(), [], mode + ': 임시 폴더 정리');
      assert.ok(!e.text().includes(TOK));
    } finally { e.done(); }
  }
});

test('push 건너뜀: 로그인 파일 없음(키체인 등)·계정 정보 없음·심볼릭 링크·Windows 미지원', { skip: !POSIX }, async () => {
  const e = mkEnv([], [['nofile', { c: null, email: 'a@e.com' }], ['noid', {}], ['link', { c: null, email: 'l@e.com' }]]);
  try {
    const ld = e.store.sessions().find(s => s.name === 'link').configDir; fs.writeFileSync(path.join(e.root, 'real.json'), cred()); fs.symlinkSync(path.join(e.root, 'real.json'), path.join(ld, '.credentials.json'));
    e.store.platform = 'darwin';
    const res = await O.push([], { run: e.run(), store: e.store, io: e.io(), log: e.log });
    assert.deepEqual(res.map(r => r.status), ['skipped', 'skipped', 'skipped']);
    assert.match(e.text(), /키체인/); assert.match(e.text(), /계정 정보/); assert.match(e.text(), /심볼릭 링크/);
    e.store.platform = 'win32';
    await assert.rejects(O.push([], { run: e.run(), store: e.store, io: e.io(), log: e.log }), /Windows/);
    assert.deepEqual(e.calls().filter(c => c.includes('add')), []);
  } finally { e.done(); }
});

test('Orca 공유 프로필: 완전 삭제는 폴더를 지우지 않고, import/로그인 갱신/폴더째 동기화도 Orca 폴더를 건드리지 않음', async () => {
  const e = mkEnv([{ email: 'a@e.com' }]);
  try {
    const home = e.accts[0].home;
    const prof = { name: 'sh', toolCommand: 'claude', configDir: home, orca: { shared: true, accountId: 'id-1' } };
    e.store.save(prof);
    const before = e.snap(home);
    assert.equal(purgeConfigDir(prof), false); assert.ok(fs.existsSync(home));
    const plain = path.join(e.root, 'plain'); fs.mkdirSync(plain); assert.equal(purgeConfigDir({ name: 'p', configDir: plain }), true); assert.ok(!fs.existsSync(plain));
    // import: 같은 이름의 가져오기 항목은 건너뜀
    const item = I.checkItems([{ name: 'sh', default: false, data: cred('NEW') }]);
    const pl = I.plan(item, { store: e.store });
    assert.equal(pl[0].action, 'skip'); assert.match(pl[0].reason, /Orca/);
    // 인증 갱신(렌더 전에 거부)
    const r = await renewAuth(prof, { io: {} });
    assert.equal(r.ok, false); assert.match(r.line, /Orca/);
    // 폴더째 동기화: 이름이 같거나 폴더가 같으면 충돌
    assert.ok(O.sharedConflict([prof], 'sh', 'claude', path.join(e.root, 'whatever')));
    assert.ok(O.sharedConflict([prof], 'other', 'claude', home));
    assert.equal(O.sharedConflict([prof], 'other', 'claude', path.join(e.root, 'x')), null);
    assert.deepEqual(e.snap(home), before);
  } finally { e.done(); }
});

test('CLI: 비대화형이면 pull/push 를 Orca 호출 전에 거부, status 는 동작, 도움말, shouldEnsureDaemon 제외', { skip: !POSIX }, () => {
  assert.equal(shouldEnsureDaemon('orca'), false);
  const e = mkEnv([{ email: 'a@e.com' }]);
  try {
    const bin = path.join(e.root, 'orca-cli'); fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${path.join(e.root, 'fake-orca.js')}" "$@"\n`, { mode: 0o755 });
    const env = { ...process.env, HOME: e.home, USERPROFILE: e.home, XDG_CONFIG_HOME: path.join(e.home, '.config'), ORCA_CLI_COMMAND: bin, FAKE_STATE: path.join(e.root, 'state.json') };
    const run = (...a) => spawnSync(process.execPath, [LAUNCHER, 'orca', ...a], { cwd: e.home, env, encoding: 'utf8', input: '' });
    for (const sub of ['pull', 'push']) { const r = run(sub); assert.notEqual(r.status, 0); assert.match(r.stderr, /TTY/); }
    assert.deepEqual(e.calls(), [], '거부 전에 Orca 를 부르지 않음');
    assert.deepEqual(fs.readdirSync(e.home).filter(f => f.startsWith('.claude')), []);
    let r = run('status'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Orca에만\s*$|Orca에만/m); assert.match(r.stdout, /a@e\.com/);
    r = run('--help'); assert.equal(r.status, 0); assert.match(r.stdout, /void orca pull/);
    r = run('nope'); assert.notEqual(r.status, 0);
    r = spawnSync(process.execPath, [LAUNCHER, 'orca', 'status'], { cwd: e.home, env: { ...env, ORCA_CLI_COMMAND: path.join(e.root, 'missing') }, encoding: 'utf8', input: '' });
    assert.notEqual(r.status, 0); assert.match(r.stderr, /찾을 수 없습니다/);
  } finally { e.done(); }
});

test('push: 실행 중인 세션이나 대화 기록이 있는 프로필은 전환하지 않고 따로 로그인만 제안, 거절하면 그대로', { skip: !POSIX }, async () => {
  const e = mkEnv([], [['hist', { email: 'h@e.com' }], ['busy', { email: 'b@e.com' }]]);
  const [hist, busy] = e.store.sessions().map(s => s.configDir);
  fs.mkdirSync(path.join(hist, 'projects', '-work')); fs.writeFileSync(path.join(hist, 'projects', '-work', 'a.jsonl'), 'x');
  const linux = process.platform === 'linux'; // 실행 중 검사는 /proc 기반
  const child = require('child_process').spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1e3)'], { env: { ...process.env, CLAUDE_CONFIG_DIR: busy }, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise(r => child.stdout.once('data', r));
    const before = [e.snap(hist), e.snap(busy)];
    const res = await O.push(linux ? [] : ['hist'], { run: e.run(), store: e.store, io: e.io(false), log: e.log });
    assert.ok(res.every(r => r.status === 'declined'), JSON.stringify(res));
    assert.deepEqual(e.calls().filter(c => c.includes('add')), []);
    assert.match(e.text(), /대화 기록이 있음/);
    if (linux) assert.match(e.text(), /실행 중인 claude/);
    assert.deepEqual([e.snap(hist), e.snap(busy)], before);
    assert.equal(e.accountsNow().length, 0);
  } finally { child.kill(); e.done(); }
});

test('push 따로 로그인: Orca 에 계정만 추가되고 void 프로필은 그대로. 다른 계정으로 로그인·취소는 실패로 알림', { skip: !POSIX }, async () => {
  for (const [who, status, re] of [['H@e.com', 'added', /그대로/], ['other@e.com', 'failed', /다른 계정/], ['', 'failed', /추가되지 않음/]]) {
    const e = mkEnv([], [['hist', { email: 'h@e.com' }]]);
    try {
      const prof = e.store.sessions()[0];
      fs.mkdirSync(path.join(prof.configDir, 'projects', '-work')); fs.writeFileSync(path.join(prof.configDir, 'projects', '-work', 'a.jsonl'), 'x');
      const bin = path.join(e.root, 'bin'); fs.mkdirSync(bin); // 사용자가 브라우저에서 로그인한 결과를 흉내 내는 claude
      fs.writeFileSync(path.join(bin, 'claude'), who ? `#!/bin/sh\necho '${JSON.stringify({ oauthAccount: { emailAddress: who, organizationUuid: 'org-1' } })}' > "$CLAUDE_CONFIG_DIR/.claude.json"\necho '{}' > "$CLAUDE_CONFIG_DIR/.credentials.json"\n` : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const before = e.snap(prof.configDir), base = e.run(), seen = [];
      const run = (a, o = {}) => { if (a[1] === 'add') seen.push(o.interactive); return base(a, { env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } }); };
      const [r] = await O.push([], { run, store: e.store, io: e.io(), log: e.log });
      assert.equal(r.status, status, e.text()); assert.match(r.reason, re);
      assert.deepEqual(seen, [true], '로그인은 터미널을 그대로 이어받아야 함');
      assert.deepEqual(e.store.sessions(), [prof]); assert.deepEqual(e.snap(prof.configDir), before);
      assert.ok(!e.text().includes(TOK));
    } finally { e.done(); }
  }
});
