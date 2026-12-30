#!/usr/bin/env node
'use strict';
// ai-login <계정> — Claude 구독 로그인을 그 계정의 void 브라우저 프로필에서 「승인」만 눌러 갱신한다(OmniRoute → Orca).
// 대상마다 임시 CLAUDE_CONFIG_DIR 에서 `claude auth login` 을 따로 돌린다(갱신 토큰을 두 곳이 나눠 갖지 않는다).
// 이메일·조직이 기대와 같을 때만 저장한다. 원격 디버깅(CDP)은 켜지 않고, 「승인」은 사람이 누른다.
//   OmniRoute: 정식 관리 API `POST /api/providers/claude-auth/import` (관리 토큰, 코드 붙여넣기 없음)
//   Orca: 앱의 재로그인과 같은 RPC accounts.beginClaudeSignIn → finishClaudeSignIn (CLI `account add` 는 기존 계정을 거절한다)
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const vb = require('./voidBrowser');
const store = require('./voidBrowserStore');
const link = require('./voidBrowserLink');
const orca = require('./voidOrca');
const { storageDir } = require('./storage');

const TARGETS = ['omniroute', 'orca'];
const CONFIG = () => path.join(storageDir(), 'ai-login.json');
const EXAMPLE = () => `{
  "accounts": { "someone@example.com": "브라우저프로필이름" },
  "omniroute": {
    "url": "http://127.0.0.1:20128",
    "tokenFile": "${path.join(storageDir(), 'omniroute-token')}",
    "loginsFile": "/경로/omniroute-logins.json"
  }
}`;
const HELP = () => `ai-login — Claude 구독 로그인 갱신 (OmniRoute → Orca, 「승인」은 직접 클릭)

사용법: ai-login <계정> [--only omniroute|orca]
  <계정>  이메일 또는 @ 앞부분 (예: user1)

흐름: void 마스터 패스프레이즈 입력 → 그 계정의 브라우저 프로필을 원격 보기로 켬(안내되는 ssh 터널과 링크를
메인 PC 에서 열기) → 창에 승인 화면이 차례로 뜸 → 「승인」 클릭 → 이메일/종료일 확인 → 프로필을 끄고 재암호화.
이미 켜져 있던 프로필은 끄지 않습니다. 취소는 Ctrl-C.

설정: ${CONFIG()}
${EXAMPLE()}
  (선택) "orca": {"userDataDir": "~/.orca"}, "timeoutSec": {"connect": 600, "login": 600}

처음 한 번: OmniRoute 대시보드 → Settings → Access Tokens → 새 토큰(scope: admin) 생성 후
  (umask 077; cat > <tokenFile>)   # 토큰 붙여넣고 Enter, Ctrl-D`;

const home = (p) => p.replace(/^~(?=\/|$)/, os.homedir());
const lower = (s) => String(s || '').toLowerCase();
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const endOf = (cred) => { const t = cred && cred.claudeAiOauth && cred.claudeAiOauth.refreshTokenExpiresAt; return t ? day(new Date(t)) : '알 수 없음'; };
function writeAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.ai-login-${process.pid}`;
  try { fs.writeFileSync(tmp, data, { mode, flag: 'wx' }); fs.chmodSync(tmp, mode); fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}

function loadConfig(file = CONFIG()) {
  let c; try { c = readJson(file); } catch (e) { throw new Error(`설정을 읽을 수 없습니다: ${file} (${e.code || 'JSON 오류'})\n${EXAMPLE()}`); }
  if (!c.accounts || typeof c.accounts !== 'object') throw new Error(`설정에 accounts 가 없습니다: ${file}`);
  return c;
}
function resolveAccount(cfg, name) {
  const hits = Object.keys(cfg.accounts).filter(e => lower(e) === lower(name) || lower(e).split('@')[0] === lower(name));
  if (hits.length !== 1) throw new Error(`설정에서 계정을 ${hits.length ? '하나로 고를 수 없습니다' : '찾지 못했습니다'}: ${name} (있는 계정: ${Object.keys(cfg.accounts).join(', ')})`);
  return { email: hits[0], profile: cfg.accounts[hits[0]] };
}

// ── OmniRoute ──────────────────────────────────────────────────────────────────
function omniClient(cfg) {
  const o = cfg.omniroute || {};
  if (!o.url || !o.tokenFile || !o.loginsFile) throw new Error('설정에 omniroute.url / tokenFile / loginsFile 이 필요합니다.');
  const file = home(o.tokenFile);
  const guide = `OmniRoute 대시보드 → Settings → Access Tokens → 새 토큰(scope: admin) 을 만든 뒤\n  (umask 077; cat > ${file})   # 붙여넣고 Enter, Ctrl-D`;
  let st; try { st = fs.statSync(file); } catch { throw new Error(`OmniRoute 관리 토큰 파일이 없습니다: ${file}\n${guide}`); }
  if (st.mode & 0o077) throw new Error(`토큰 파일 권한이 넓습니다. 실행: chmod 600 ${file}`);
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!token) throw new Error(`토큰 파일이 비어 있습니다: ${file}\n${guide}`);
  const call = async (method, route, body) => {
    let r; try {
      r = await fetch(new URL(route, o.url), { method, redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    } catch (e) { throw new Error(`OmniRoute 에 연결할 수 없습니다 (${o.url}: ${e.name})`); }
    const j = await r.json().catch(() => null);
    return { status: r.status, body: j };
  };
  const ok = async (method, route, body) => {
    const r = await call(method, route, body);
    if (r.status === 401 || r.status === 403) throw new Error(`OmniRoute 가 관리 토큰을 거절했습니다 (${r.status}). admin scope 토큰이 필요합니다.\n${guide}`);
    if (r.status >= 300 || !r.body) throw new Error(`OmniRoute ${method} ${route} 실패 (${r.status}${r.body && r.body.code ? ' ' + r.body.code : ''})`);
    return r.body;
  };
  const connections = async () => ((await ok('GET', '/api/providers')).connections || []).filter(x => x.provider === 'claude' && x.authType === 'oauth');
  return {
    loginsFile: home(o.loginsFile), ok, connections,
    // 승인을 누른 뒤에야 권한 부족을 알게 되지 않도록, 빈 본문(아무것도 바꾸지 않고 400)으로 쓰기 권한을 먼저 확인한다.
    async probe() {
      const r = await call('POST', '/api/providers/claude-auth/import', {});
      if (r.status !== 400) await ok('POST', '/api/providers/claude-auth/import', {});
    },
  };
}

async function saveOmni(omni, email, before, login) {
  const r = await omni.ok('POST', '/api/providers/claude-auth/import', { source: { kind: 'json', json: login.cred }, overwriteExisting: true });
  const conn = r.connection || {};
  if (lower(conn.email) !== lower(email)) throw new Error(`OmniRoute 에 저장된 이메일이 다릅니다: ${conn.email || '(없음)'} — 대시보드에서 연결 ${conn.id} 를 확인하세요`);
  if (before && conn.id !== before.id) throw new Error(`기존 연결을 갱신하지 않고 새 연결(${conn.id})이 생겼습니다 — 대시보드에서 예전 연결 ${before.id} 와 정리하세요`);
  if (!conn.isActive) await omni.ok('PUT', `/api/providers/${conn.id}`, { isActive: true });
  const now = (await omni.connections()).find(x => x.id === conn.id) || {};
  const state = `${now.isActive ? '활성' : '비활성'}/${now.testStatus || '?'}`;
  if (!now.isActive || now.testStatus !== 'active') throw new Error(`저장은 됐지만 연결 상태가 정상이 아닙니다: ${state}`);
  try { // 다른 키는 유지
    const logins = readJson(omni.loginsFile);
    writeAtomic(omni.loginsFile, JSON.stringify({ ...logins, [email]: day(new Date()) }) + '\n', fs.statSync(omni.loginsFile).mode & 0o777);
  } catch (e) { throw new Error(`OmniRoute 로그인은 저장됐지만 날짜 기록에 실패했습니다: ${omni.loginsFile} (${e.code || e.message})`); }
  return `${state}, 로그인 종료일 ${endOf(login.cred)}`;
}

// ── Orca ───────────────────────────────────────────────────────────────────────
// Orca CLI 와 같은 런타임 RPC(unix 소켓, 줄 단위 JSON). Orca 내부 규약이라 버전이 바뀌면 여기서 실패한다.
function orcaRpc(dir, method, params) {
  return new Promise((resolve, reject) => {
    let meta, ep;
    try { meta = readJson(path.join(dir, 'orca-runtime.json')); ep = meta.transports.find(t => t.kind === 'unix').endpoint; }
    catch { return reject(new Error(`Orca 런타임 정보를 읽을 수 없습니다 (${dir}) — Orca 가 실행 중인지 확인하세요`)); }
    const id = require('crypto').randomUUID();
    let buf = '';
    const s = net.connect(ep, () => s.write(JSON.stringify({ id, authToken: meta.authToken, method, params }) + '\n'));
    const done = (err, v) => { s.destroy(); if (err) reject(err); else resolve(v); };
    s.setTimeout(120000, () => done(new Error(`Orca ${method} 응답 없음`)));
    s.on('error', (e) => done(new Error(`Orca 에 연결할 수 없습니다 (${e.code})`)));
    s.on('close', () => done(new Error(`Orca ${method} 응답 전에 연결이 끊겼습니다`)));
    s.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        let m; try { m = JSON.parse(buf.slice(0, i)); } catch { m = null; }
        buf = buf.slice(i + 1);
        if (m && m.id === id) return done(m.ok ? null : new Error(`Orca ${method} 실패: ${(m.error && m.error.message) || '?'}`), m.result);
      }
    });
  });
}
function orcaAccount(list, email) {
  const hits = list.filter(a => lower(a.email) === lower(email));
  if (hits.length !== 1) throw new Error(`Orca 에 ${email} 계정이 ${hits.length}개입니다 — 1개일 때만 갱신합니다(없으면 \`orca account add\`).`);
  return hits[0];
}

async function saveOrca({ rpc, list, claude }, acct, login) {
  const before = list().map(a => a.id).sort().join();
  const r = await rpc('accounts.beginClaudeSignIn', { accountId: acct.id });
  const params = { accountId: acct.id, ...(r.runtime ? { runtime: r.runtime } : {}) };
  const files = [];
  try {
    if (r.accountId !== acct.id || (r.runtime && r.runtime !== 'host') || fs.realpathSync(r.configDir) !== fs.realpathSync(acct.home)) throw new Error('Orca 가 예상과 다른 계정 폴더를 알려 줬습니다');
    // `claude auth login` 이 이 폴더에 썼을 두 가지(로그인 파일, oauthAccount)만 바꾼다. 다른 키는 유지.
    for (const [name, patch] of [['.credentials.json', login.cred], ['.claude.json', { oauthAccount: login.oauthAccount }]]) {
      const file = path.join(r.configDir, name);
      const old = fs.existsSync(file) ? fs.readFileSync(file) : null;
      const data = JSON.stringify({ ...(old ? JSON.parse(old) : {}), ...patch }, null, 2);
      files.push([file, old]); writeAtomic(file, data);
    }
    await rpc('accounts.finishClaudeSignIn', params);
  } catch (e) {
    for (const [file, old] of files) { if (old) writeAtomic(file, old); else fs.rmSync(file, { force: true }); }
    await rpc('accounts.cancelClaudeSignIn', params).catch(() => {});
    throw e;
  }
  const after = list();
  if (after.map(a => a.id).sort().join() !== before) throw new Error('Orca 계정 목록이 바뀌었습니다 — `orca account list` 로 중복을 확인하세요');
  const now = orcaAccount(after, acct.email);
  const st = claudeStatus(claude, now.home);
  if (!st.loggedIn || lower(st.email) !== lower(acct.email) || now.needsSignIn) throw new Error(`저장 후 확인 실패: 로그인 ${st.loggedIn ? st.email : '안 됨'}${now.needsSignIn ? ', Orca 로그인 필요 상태' : ''}`);
  return `로그인됨, 로그인 종료일 ${endOf(readJson(path.join(now.home, '.credentials.json')))}`;
}

// ── 로그인 ─────────────────────────────────────────────────────────────────────
// 환경에 든 토큰/API 키가 있으면 claude 가 로그인 파일 대신 그것을 쓴다 — 빼고 돌린다.
function claudeEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN']) delete env[k];
  return env;
}
function claudeStatus(claude, dir) {
  const r = spawnSync(claude, ['auth', 'status', '--json'], { env: claudeEnv({ CLAUDE_CONFIG_DIR: dir }), encoding: 'utf8', timeout: 30000 });
  try { return JSON.parse(r.stdout); } catch { return { loggedIn: false }; }
}

const live = new Set(); // 새 로그인 파일이 든 임시 폴더 — 어떻게 끝나든 지운다
process.on('exit', () => { for (const d of live) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} });

// 떠 있는 감독 크롬에 승인 화면을 열고, 서버 localhost 콜백까지 기다린다. 저장은 하지 않는다.
async function claudeLogin({ claude, root, profile, exe, env, signal, timeoutMs, pollMs, email, org }) {
  const state = store.readJson(path.join(store.profDir(root, profile), 'state.json')) || {};
  if (!state.runDir || !state.pid) throw new Error('브라우저 실행 정보를 읽을 수 없습니다');
  const tmp = fs.mkdtempSync(path.join(storageDir(), '.ai-login-'));
  live.add(tmp);
  try {
    const armed = path.join(tmp, 'armed'), shim = path.join(tmp, 'open-url.sh'), dir = path.join(tmp, 'cfg');
    fs.writeFileSync(armed, '1', { mode: 0o600 });
    fs.writeFileSync(shim, link.shimScript({ armed, runDir: state.runDir, pid: state.pid, exe }), { mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 });
    const res = await link.runLogin(claude, ['auth', 'login', '--claudeai', '--email', email], claudeEnv({ ...env, CLAUDE_CONFIG_DIR: dir, BROWSER: shim }), {
      signal, timeoutMs, pollMs, alive: async () => (await vb.status(profile, { root })).running,
    });
    if (res.why !== 'exit') throw new Error({ timeout: '승인 시간 초과', cancel: '취소됨', 'browser-closed': '브라우저가 닫힘' }[res.why]);
    if (res.code !== 0) throw new Error(`승인이 취소됐거나 로그인에 실패했습니다 (claude exit ${res.code})`);
    const st = claudeStatus(claude, dir);
    if (!st.loggedIn) throw new Error('로그인 확인 실패');
    if (lower(st.email) !== lower(email)) throw new Error(`다른 계정으로 로그인됐습니다: 기대 ${email}, 실제 ${st.email || '(알 수 없음)'} — 저장하지 않았습니다`);
    if (org && st.orgId !== org) throw new Error(`${email} 의 다른 조직으로 로그인됐습니다 — 저장하지 않았습니다`);
    const cred = readJson(path.join(dir, '.credentials.json'));
    if (!cred.claudeAiOauth || !cred.claudeAiOauth.refreshToken) throw new Error('새 로그인 파일이 올바르지 않습니다');
    const oauthAccount = readJson(path.join(dir, '.claude.json')).oauthAccount;
    if (!oauthAccount) throw new Error('새 로그인의 계정 정보가 없습니다');
    return { cred, oauthAccount };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); live.delete(tmp); }
}

// ── 흐름 ───────────────────────────────────────────────────────────────────────
// d: 시험용 주입 {cfg, root, io:{ask,say}, signal, view, bin, claude, orcaRun, pollMs}
async function run(argv, d = {}) {
  const say = (d.io && d.io.say) || ((m) => console.log(m));
  const args = [...argv];
  let only = null;
  const i = args.indexOf('--only');
  if (i >= 0) { only = args[i + 1]; args.splice(i, 2); if (!TARGETS.includes(only)) throw new Error('사용법: --only omniroute|orca'); }
  if (args.length !== 1 || args[0].startsWith('-')) throw new Error('사용법: ai-login <계정> [--only omniroute|orca]  (ai-login --help)');

  const cfg = d.cfg || loadConfig();
  const { email, profile } = resolveAccount(cfg, args[0]);
  const targets = only ? [only] : TARGETS;
  const claude = d.claude || 'claude';
  const root = d.root;

  // 저장 대상을 먼저 확인한다 — 안 되면 패스프레이즈도 묻기 전에 끝낸다.
  let omni = null, omniConn = null, acct = null, list = null, rpc = null;
  if (targets.includes('omniroute')) {
    omni = omniClient(cfg);
    await omni.probe();
    const same = (await omni.connections()).filter(x => lower(x.email) === lower(email));
    if (same.length > 1) throw new Error(`OmniRoute 에 ${email} 연결이 ${same.length}개입니다 — 대시보드에서 하나만 남긴 뒤 다시 시도하세요`);
    omniConn = same[0] || null;
  }
  if (targets.includes('orca')) {
    list = () => orca.listAccounts(d.orcaRun || orca.defaultRun);
    acct = orcaAccount(list(), email);
    const dir = home((cfg.orca && cfg.orca.userDataDir) || process.env.ORCA_USER_DATA_PATH || '~/.orca');
    rpc = (m, p) => orcaRpc(dir, m, p);
    await rpc('status.get');
  }
  const org = (acct && acct.organizationUuid) || (omniConn && omniConn.providerSpecificData && omniConn.providerSpecificData.organizationUUID) || null;

  await vb.ensureUnlocked((d.io && d.io.ask) || vb.askSecret, { root });
  const sec = cfg.timeoutSec || {};
  const signal = d.signal || new AbortController().signal;
  const view = d.view || require('./voidBrowserView');
  let remote = null;
  const done = [], results = [];
  try {
    const st = await vb.status(profile, { root });
    let env;
    if (st.running) { // 원래 켜 둔 것은 옮기거나 끄지 않는다
      if (st.headless) throw new Error(`'${profile}' 이 headless 로 실행 중이라 창이 없습니다 — void browser stop ${profile} 후 다시 시도하세요`);
      say(`'${profile}' 은(는) 이미 실행 중 — 그 창에 승인 화면을 열고, 끝나도 끄지 않습니다. (창이 안 보이면 Ctrl-C 후 void browser stop ${profile})`);
      env = vb.displayEnv();
    } else {
      remote = await view.open(profile, { root, bin: d.bin });
      say(view.instructions(remote));
      const w = await remote.waitConnected((sec.connect || 600) * 1000, signal);
      if (w !== 'ok') throw new Error({ timeout: '원격 보기 접속 시간 초과', cancel: '취소됨', closed: '브라우저가 종료됨' }[w]);
      env = remote.env;
    }
    const exe = d.bin || vb.findBinary({ root });
    for (const t of targets) {
      if (signal.aborted) throw new Error('취소됨');
      say(`\n[${t}] 브라우저 창에서 ${email} 인지 확인하고 「승인」을 누르세요. (취소: Ctrl-C)`);
      const login = await claudeLogin({ claude, root, profile, exe, env, signal, email, org, timeoutMs: (sec.login || 600) * 1000, pollMs: d.pollMs });
      const line = t === 'omniroute' ? await saveOmni(omni, email, omniConn, login) : await saveOrca({ rpc, list, claude }, acct, login);
      done.push(t); results.push(`  ${t}: ${email} — ${line}`);
    }
    say(`\n완료:\n${results.join('\n')}`);
    return { ok: true, results };
  } catch (e) {
    const left = targets.filter(t => !done.includes(t));
    e.message = `${left[0] ? `[${left[0]}] ` : ''}${e.message}${results.length ? `\n성공한 것:\n${results.join('\n')}` : ''}\n실패/미실행: ${left.join(', ')}`;
    throw e;
  } finally {
    if (remote) { await remote.stop(); say(`'${profile}' 종료, 재암호화 완료`); }
  }
}

async function cli(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { console.log(HELP()); return 0; }
  if (!process.stdin.isTTY) throw new Error('터미널에서 직접 실행하세요 (패스프레이즈는 직접 입력).');
  const ac = new AbortController();
  process.on('SIGINT', () => ac.abort()); // 정리(프로필 종료·재암호화)를 마치고 끝낸다
  await run(argv, { signal: ac.signal });
  return 0;
}

module.exports = { run, cli, loadConfig, resolveAccount, orcaRpc, HELP };

if (require.main === module) {
  cli(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error('실패: ' + e.message); process.exit(1); });
}
