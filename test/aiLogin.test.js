'use strict';
// ai-login — 가짜 claude/크롬/Xvnc, 가짜 OmniRoute(HTTP)·Orca(unix 소켓 RPC)만 사용한다. 실제 로그인/계정/프로필 없음.
const test = require('node:test');
const linuxTest = process.platform === 'linux' ? test : test.skip;
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'al-t-'));
const RUN = tmp();
const FIX = path.join(__dirname, '..', 'test-fixtures');
process.env.VOID_BROWSER_RUN_BASE = RUN;
process.env.XDG_CONFIG_HOME = tmp();
process.env.STUB_LOG = path.join(tmp(), 'browser.log');
process.env.VOID_VIEW_XVNC = path.join(FIX, 'browser-view', 'stubXvnc.js');
process.env.VOID_VIEW_WM = path.join(FIX, 'browser-view', 'stubWm.js');
const vb = require('../lib/voidBrowser');
const store = require('../lib/voidBrowserStore');
const ai = require('../lib/aiLogin');
const { storageDir } = require('../lib/storage');

const BIN = path.join(FIX, 'browser-link', 'stubBrowser.js');
const CLAUDE = path.join(FIX, 'ai-login', 'claude');
const EMAIL = 'user1@example.com';
const PASS = 'correct horse battery';
const plainLeft = () => fs.readdirSync(RUN).filter(d => d.startsWith('void-browser-') || d.startsWith('void-view-'))
  .concat(fs.readdirSync(storageDir()).filter(d => d.startsWith('.ai-login-')));

async function env(t) {
  const root = tmp(); store.lock(); store.unlock(root, PASS); await vb.create('b1', { root });
  const base = tmp();
  const log = []; // 상태를 바꾸는 요청만
  const conn = { id: 'c1', provider: 'claude', authType: 'oauth', email: EMAIL, isActive: false, testStatus: 'expired', providerSpecificData: { organizationUUID: 'org1' } };
  const omniSrv = http.createServer((q, r) => {
    let body = ''; q.on('data', c => body += c); q.on('end', () => {
      const send = (code, j) => { r.writeHead(code); r.end(JSON.stringify(j)); };
      if (q.headers.authorization !== 'Bearer oma_live_fake') return send(401, {});
      if (q.method === 'GET') return send(200, { connections: [conn] });
      const j = JSON.parse(body);
      if (q.method === 'PUT') { log.push('PUT'); Object.assign(conn, j); return send(200, {}); }
      if (!j.source) return send(400, {});
      log.push('import'); assert.equal(j.overwriteExisting, true); conn.testStatus = 'active';
      send(200, { connection: { ...conn }, created: false });
    });
  });
  await new Promise(r => omniSrv.listen(0, '127.0.0.1', r));

  const orcaHome = path.join(base, 'orca-home'); fs.mkdirSync(orcaHome);
  const cred = path.join(orcaHome, '.credentials.json');
  const OLD = JSON.stringify({ claudeAiOauth: { accessToken: 'old' }, mcpOAuth: { keep: 1 } });
  fs.writeFileSync(cred, OLD); fs.writeFileSync(path.join(orcaHome, '.claude.json'), JSON.stringify({ other: 1 }));
  const acct = { id: 'a1', email: EMAIL, home: orcaHome, organizationUuid: 'org1' };
  const orcaDir = path.join(base, 'orca'); fs.mkdirSync(orcaDir);
  const sock = path.join(orcaDir, 'rpc.sock');
  fs.writeFileSync(path.join(orcaDir, 'orca-runtime.json'), JSON.stringify({ authToken: 'rpc-token', transports: [{ kind: 'unix', endpoint: sock }] }));
  const orcaState = { finishFails: false };
  const orcaSrv = net.createServer((c) => c.on('data', (d) => {
    const m = JSON.parse(d); assert.equal(m.authToken, 'rpc-token');
    if (m.method !== 'status.get') log.push(m.method.replace('accounts.', ''));
    const result = m.method === 'accounts.beginClaudeSignIn' ? { accountId: m.params.accountId, runtime: 'host', configDir: orcaHome } : {};
    const fail = orcaState.finishFails && m.method === 'accounts.finishClaudeSignIn';
    c.write('{"_keepalive":true}\n' + JSON.stringify(fail ? { id: m.id, ok: false, error: { message: 'boom' } } : { id: m.id, ok: true, result }) + '\n');
  }));
  await new Promise(r => orcaSrv.listen(sock, r));

  const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, 'oma_live_fake\n', { mode: 0o600 });
  const loginsFile = path.join(base, 'logins.json'); fs.writeFileSync(loginsFile, JSON.stringify({ [EMAIL]: '2000-01-01', 'other@example.com': '2000-01-02' }));
  const cfg = { accounts: { [EMAIL]: 'b1' }, orca: { userDataDir: orcaDir }, timeoutSec: { connect: 10, login: 10 },
    omniroute: { url: `http://127.0.0.1:${omniSrv.address().port}`, tokenFile, loginsFile } };

  const said = [];
  const say = (m) => { // 소유자 역할: 원격 보기 링크가 안내되면 접속한다
    said.push(m);
    const u = /http:\/\/127\.0\.0\.1:(\d+)\/#t=([\w-]+)/.exec(m); if (u) connect(u[1], u[2]);
  };
  let asked = 0;
  const d = { root, cfg, bin: BIN, claude: CLAUDE, pollMs: 100, io: { say, ask: async () => { asked++; return PASS; } },
    orcaRun: () => ({ status: 0, stdout: JSON.stringify({ result: { accounts: [acct] } }) }) };
  t.after(() => { omniSrv.close(); orcaSrv.close(); delete process.env.STUB_MODE; delete process.env.STUB_EMAIL; });
  const logins = () => JSON.parse(fs.readFileSync(loginsFile, 'utf8'));
  return { root, d, cfg, conn, log, said, cred, OLD, orcaHome, orcaState, logins, tokenFile, asked: () => asked };
}

async function connect(port, token) {
  const origin = `http://127.0.0.1:${port}`;
  const r = await fetch(`${origin}/auth`, { method: 'POST', headers: { Origin: origin }, body: token });
  const WebSocket = require('ws');
  new WebSocket(`ws://127.0.0.1:${port}/ws`, ['binary'], { headers: { Origin: origin, Cookie: r.headers.get('set-cookie').split(';')[0] } }).on('error', () => {});
}
const untouched = (e) => {
  assert.equal(fs.readFileSync(e.cred, 'utf8'), e.OLD);
  assert.equal(e.logins()[EMAIL], '2000-01-01');
};
const stopped = async (e) => { assert.equal((await vb.status('b1', { root: e.root })).running, false); assert.deepEqual(plainLeft(), []); };

linuxTest('success: OmniRoute then Orca, date updated, profile stopped, no secrets printed', async (t) => {
  const e = await env(t);
  const r = await ai.run(['user1'], e.d);
  assert.equal(r.ok, true);
  assert.deepEqual(e.log, ['import', 'PUT', 'beginClaudeSignIn', 'finishClaudeSignIn']);
  assert.match(r.results[0], /omniroute: user1@example\.com — 활성\/active, 로그인 종료일 2027-01-27/);
  assert.match(r.results[1], /orca: user1@example\.com — 로그인됨/);
  assert.notEqual(e.logins()[EMAIL], '2000-01-01');
  assert.equal(e.logins()['other@example.com'], '2000-01-02');
  const cred = JSON.parse(fs.readFileSync(e.cred, 'utf8'));
  assert.equal(cred.claudeAiOauth.refreshToken, 'SECRET-new-refresh'); assert.deepEqual(cred.mcpOAuth, { keep: 1 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(e.orcaHome, '.claude.json'))).other, 1);
  assert.doesNotMatch(e.said.join('\n'), /SECRET|oma_live|state=/);
  await stopped(e);
});

linuxTest('wrong email: nothing saved anywhere, stops at the first target', async (t) => {
  const e = await env(t); process.env.STUB_EMAIL = 'someone@else.com';
  await assert.rejects(ai.run(['user1'], e.d), /실제 someone@else\.com — 저장하지 않았습니다[\s\S]*실패\/미실행: omniroute, orca/);
  assert.deepEqual(e.log, []); untouched(e); await stopped(e);
});

linuxTest('approval cancelled / timed out / aborted (Ctrl-C signal): nothing saved, profile stopped', async (t) => {
  for (const [mode, sec, abortMs, re] of [['cancel', 10, 0, /취소됐거나/], ['hang', 1, 0, /시간 초과/], ['hang', 10, 1500, /취소됨/]]) {
    const e = await env(t); process.env.STUB_MODE = mode; e.cfg.timeoutSec.login = sec;
    const ac = new AbortController(); if (abortMs) setTimeout(() => ac.abort(), abortMs);
    await assert.rejects(ai.run(['user1', '--only', 'orca'], { ...e.d, signal: ac.signal }), re);
    assert.deepEqual(e.log, []); untouched(e); await stopped(e);
  }
});

linuxTest('Orca finish failure restores the previous login files and cancels the sign-in', async (t) => {
  const e = await env(t); e.orcaState.finishFails = true;
  await assert.rejects(ai.run(['user1'], e.d), /boom[\s\S]*성공한 것:[\s\S]*omniroute[\s\S]*실패\/미실행: orca/);
  assert.equal(fs.readFileSync(e.cred, 'utf8'), e.OLD);
  assert.equal(e.log.at(-1), 'cancelClaudeSignIn'); await stopped(e);
});

linuxTest('missing / refused management token: guidance, before the passphrase is asked', async (t) => {
  const e = await env(t);
  fs.writeFileSync(e.tokenFile, 'wrong'); await assert.rejects(ai.run(['user1'], e.d), /거절했습니다 \(401\)[\s\S]*Access Tokens/);
  fs.rmSync(e.tokenFile); await assert.rejects(ai.run(['user1'], e.d), /토큰 파일이 없습니다[\s\S]*Access Tokens/);
  assert.equal(e.asked(), 0); assert.deepEqual(e.log, []);
});

linuxTest('a profile that was already running is left running', async (t) => {
  const e = await env(t); process.env.DISPLAY = process.env.DISPLAY || ':0';
  await vb.start('b1', { root: e.root, bin: BIN });
  await ai.run(['user1', '--only', 'omniroute'], e.d);
  assert.equal((await vb.status('b1', { root: e.root })).running, true);
  assert.deepEqual(e.log, ['import', 'PUT']);
  await vb.stop('b1', { root: e.root });
});

// 터미널의 Ctrl-C 는 프로세스 그룹 전체(ai-login, 크롬, Xvnc)에 SIGINT 를 보낸다 — 실제 CLI 로 확인.
linuxTest('real Ctrl-C (SIGINT to the process group): exit 1, profile re-encrypted, no plaintext or temp login left', async (t) => {
  const e = await env(t);
  fs.cpSync(path.join(e.root, 'b1'), path.join(storageDir(), 'browsers', 'b1'), { recursive: true });
  fs.writeFileSync(path.join(storageDir(), 'ai-login.json'), JSON.stringify(e.cfg));
  const bindir = tmp(); fs.symlinkSync(CLAUDE, path.join(bindir, 'claude'));
  fs.writeFileSync(path.join(bindir, 'orca'), `#!/bin/sh\necho '${e.d.orcaRun().stdout}'\n`, { mode: 0o700 });
  const child = spawn(process.execPath, ['-e', `process.stdin.isTTY=true; const a=require(${JSON.stringify(require.resolve('../lib/aiLogin'))});
    a.cli(['user1','--only','orca']).then(process.exit,(x)=>{console.log('FAIL '+x.message);process.exit(1)})`], { detached: true,
    env: { ...process.env, PATH: `${bindir}:${process.env.PATH}`, ORCA_CLI_COMMAND: path.join(bindir, 'orca'), VOID_BROWSER_BIN: BIN, STUB_MODE: 'hang' } });
  let out = '', connected = false, sent = false;
  child.stdout.on('data', (d) => {
    out += d;
    const u = /http:\/\/127\.0\.0\.1:(\d+)\/#t=([\w-]+)/.exec(out);
    if (u && !connected) { connected = true; connect(u[1], u[2]); }
    if (out.includes('[orca]') && !sent) { sent = true; setTimeout(() => process.kill(-child.pid, 'SIGINT'), 1000); }
  });
  child.stdin.write(PASS + '\n');
  const code = await new Promise(r => child.on('exit', r));
  assert.equal(code, 1, out);
  assert.match(out, /FAIL[\s\S]*(취소됨|닫힘)/);
  assert.equal(fs.existsSync(path.join(storageDir(), 'browsers', 'b1', 'state.json')), false);
  assert.deepEqual(plainLeft(), []); untouched(e); assert.deepEqual(e.log, []);
});
