'use strict';
// void sync — 서로 다른 임시 HOME(가짜 저장소)과 가짜 로그인 파일만 쓴다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const S = require('../lib/voidSync');

const POSIX = process.platform !== 'win32';
const LAUNCHER = path.join(__dirname, '..', 'launcher.js');
const TOK = 'SECRET-TOKEN-zq81';
const cred = (tok, exp) => Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: tok, refreshToken: 'R-' + tok, expiresAt: exp } }));

function mkStore(profiles = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vsync-'));
  let list = [];
  const st = { home, platform: process.platform, sessions: () => list, save: (s) => { list = list.filter(x => x.name !== s.name).concat([s]); }, resolveDir: (t, n) => path.join(home, `.${t}-${n}`) };
  for (const [name, c] of profiles) { const d = path.join(home, `.claude-${name}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, '.credentials.json'), c); list.push({ name, toolCommand: 'claude', configDir: d }); }
  return st;
}
const files = (st) => fs.readdirSync(st.home).filter(f => f.startsWith('.claude-'));
const yes = () => ({ confirm: async () => true });

// 코드를 내는 쪽과 입력하는 쪽을 한 프로세스에서 짝지어 실행. via: 중간 스니퍼 프록시(선택)
async function pair({ lArgs, cArgs, lStore, cStore, lIo = yes(), cIo = yes(), tap }) {
  const lLog = [], cLog = []; let code, resolveCode; const got = new Promise(r => { resolveCode = r; });
  const lp = S.cli(lArgs, { store: lStore, io: lIo, log: m => { lLog.push(m); const x = /1회 연결\): ([0-9A-Z-]+)/.exec(m); if (x) { code = x[1]; resolveCode(x[1]); } } });
  lp.catch(() => resolveCode(null));
  const c = await got;
  let extra = [], proxy;
  if (tap) { proxy = await tap(c); extra = ['--host', '127.0.0.1', '--port', String(proxy.port)]; }
  const cp = S.cli([...cArgs, ...extra], { store: cStore, io: { ...cIo, askSecret: async () => c }, log: m => cLog.push(m) });
  const r = await Promise.allSettled([lp, cp]);
  proxy && proxy.close();
  return { r, lLog, cLog, code };
}
// TCP 중계하며 양방향 바이트를 모은다(암호화 확인용)
async function sniffer(code) {
  const { port } = S.decodeCode(code), chunks = [];
  const srv = net.createServer(c => { const u = net.connect(port, '127.0.0.1'); c.on('data', d => { chunks.push(d); u.write(d); }); u.on('data', d => { chunks.push(d); c.write(d); }); c.on('error', () => u.destroy()); u.on('error', () => c.destroy()); c.on('close', () => u.destroy()); u.on('close', () => c.destroy()); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, bytes: () => Buffer.concat(chunks), close: () => srv.close() };
}

test('PSK 암호군 확인: ECDHE-PSK-CHACHA20-POLY1305 + TLS1.2 로 협상됨', async () => {
  const l = await S.startListener({ host: '127.0.0.1' });
  const [sock, srvSock] = await Promise.all([S.dial(l.code, {}), l.accepted]);
  assert.equal(sock.getProtocol(), 'TLSv1.2');
  assert.equal(sock.getCipher().name, 'ECDHE-PSK-CHACHA20-POLY1305');
  sock.destroy(); srvSock.destroy();
});

test('왕복(내보내는 쪽이 코드): 신규 생성, 전송 바이트에 평문 토큰/이름 없음, 출력에 토큰 없음', async () => {
  const A = mkStore([['work', cred(TOK, 100)]]), B = mkStore(); let snif;
  const { r, lLog, cLog } = await pair({ lArgs: ['export', '--host', '127.0.0.1'], cArgs: ['import'], lStore: A, cStore: B, tap: async (c) => (snif = await sniffer(c)) });
  assert.deepEqual(r.map(x => x.status), ['fulfilled', 'fulfilled'], JSON.stringify(r));
  assert.deepEqual(fs.readFileSync(path.join(B.home, '.claude-work', '.credentials.json')), cred(TOK, 100));
  assert.equal(B.sessions()[0].name, 'work');
  const all = lLog.concat(cLog).join('\n');
  assert.ok(!all.includes(TOK)); assert.match(all, /두 PC에서 함께 쓰면/);
  const wire = snif.bytes();
  assert.ok(wire.length > 100);
  for (const needle of [TOK, Buffer.from(TOK).toString('base64').slice(0, 20), 'claudeAiOauth', 'work']) assert.ok(!wire.includes(needle), needle);
  assert.equal(files(A).length, 1); // 보낸 쪽엔 zip/임시 파일 없음
  assert.deepEqual(fs.readdirSync(A.home).filter(f => /zip|tmp/i.test(f)), []);
});

test('왕복(반대 방향): import --listen 이 코드를 내고 export --connect 가 입력, 갱신 + 더 최신이면 건너뜀', async () => {
  const A = mkStore([['work', cred('NEW', 900)], ['old', cred('OLDTOK', 10)]]), B = mkStore([['work', cred('PREV', 5)], ['old', cred('NEWER', 500)]]);
  const { r, lLog } = await pair({ lArgs: ['import', '--listen', '--host', '127.0.0.1'], cArgs: ['export', '--connect'], lStore: B, cStore: A });
  assert.deepEqual(r.map(x => x.status), ['fulfilled', 'fulfilled'], JSON.stringify(r));
  assert.deepEqual(fs.readFileSync(path.join(B.home, '.claude-work', '.credentials.json')), cred('NEW', 900));
  assert.deepEqual(fs.readFileSync(path.join(B.home, '.claude-old', '.credentials.json')), cred('NEWER', 500));
  assert.ok(lLog.some(l => /건너뜀\s+old — .*더 늦음/.test(l)) && lLog.some(l => /갱신\s+work/.test(l)));
});

test('틀린 코드: 연결 실패, 아무 것도 새지 않음, 받는 쪽 변경 없음', async () => {
  const A = mkStore([['work', cred(TOK, 1)]]), B = mkStore();
  const l = await S.startListener({ host: '127.0.0.1' });
  l.accepted.catch(() => {});
  const wrong = S.encodeCode(crypto.randomBytes(16), S.decodeCode(l.code).port, ['127.0.0.1']);
  const snif = await sniffer(l.code);
  await assert.rejects(S.dial(wrong, { host: '127.0.0.1', port: snif.port }), /연결하지 못했습니다/);
  assert.ok(!snif.bytes().includes('work') && !snif.bytes().includes(TOK));
  assert.deepEqual(files(B), []);
  assert.throws(() => S.decodeCode('abc-def'), /코드 형식/);
  assert.throws(() => S.decodeCode(l.code.slice(0, -2) + (l.code.endsWith('00') ? '11' : '00')), /코드 형식/); // 오타(crc)
  snif.close(); l.close();
});

test('만료 / 실패 상한 / 연결은 1회만', async () => {
  const l1 = await S.startListener({ host: '127.0.0.1', expireMs: 150 });
  await assert.rejects(l1.accepted, /만료/);
  const l2 = await S.startListener({ host: '127.0.0.1', maxFails: 3 });
  const p = S.decodeCode(l2.code).port;
  for (let i = 0; i < 3; i++) { const s = net.connect(p, '127.0.0.1'); s.on('error', () => {}); s.write('GET / HTTP/1.1\r\n\r\n'); }
  await assert.rejects(l2.accepted, /인증 실패가 너무 많아/);
  const l3 = await S.startListener({ host: '127.0.0.1' });
  const first = await S.dial(l3.code, {}); const srvSock = await l3.accepted;
  await assert.rejects(S.dial(l3.code, {}), /연결하지 못했습니다/); // 리스너가 이미 닫힘
  first.destroy(); srvSock.destroy();
});

// 가짜 보내는 쪽: 코드를 내는 리스너에 직접 붙어 프로토콜을 흉내낸다.
async function fakeSender(then) {
  const B = mkStore(); const lLog = []; let code, rc; const got = new Promise(r => { rc = r; });
  const cp = S.cli(['import', '--listen', '--host', '127.0.0.1'], { store: B, io: yes(), log: m => { lLog.push(m); const x = /1회 연결\): ([0-9A-Z-]+)/.exec(m); if (x) rc(x[1]); } });
  cp.catch(() => {});
  const sock = await S.dial(await got, {}); const chan = new S.Chan(sock);
  await chan.send({ t: 'hello', v: 1, role: 'export' }); await chan.recv();
  await then(chan, sock);
  const r = await Promise.allSettled([cp]);
  return { B, r: r[0], lLog };
}

test('중간 끊김: 프레임 도중 / 전송 후 확인 전 끊기면 받는 쪽은 아무것도 쓰지 않음', async () => {
  let x = await fakeSender(async (chan, sock) => { const h = Buffer.alloc(4); h.writeUInt32BE(5000); sock.write(Buffer.concat([h, Buffer.from('{"t":"prof')])); await new Promise(r => setTimeout(r, 100)); sock.destroy(); });
  assert.equal(x.r.status, 'rejected'); assert.deepEqual(files(x.B), []); assert.equal(x.B.sessions().length, 0);
  // 완전한 프레임을 보낸 뒤 사람이 확인하는 동안 끊김 → 적용하지 않음
  const B = mkStore(); let rc; const got = new Promise(r => { rc = r; });
  const slow = { confirm: () => new Promise(r => setTimeout(() => r(true), 400)) };
  const cp = S.cli(['import', '--listen', '--host', '127.0.0.1'], { store: B, io: slow, log: m => { const y = /1회 연결\): ([0-9A-Z-]+)/.exec(m); if (y) rc(y[1]); } });
  const sock = await S.dial(await got, {}); const chan = new S.Chan(sock);
  await chan.send({ t: 'hello', v: 1, role: 'export' }); await chan.recv();
  await chan.send({ t: 'profiles', items: [{ name: 'work', default: false, data: cred(TOK, 1).toString('base64') }] });
  await new Promise(r => setTimeout(r, 100)); sock.destroy();
  await cp.catch(() => {});
  assert.deepEqual(files(B), []); assert.equal(B.sessions().length, 0);
});

test('잘못된 형식/악성 항목을 보내면 받는 쪽은 거부', async () => {
  for (const items of [[{ name: '../x', default: false, data: cred('a', 1).toString('base64') }], [{ name: 'ok', default: false, data: Buffer.from('{"nope":1}').toString('base64') }], 'x']) {
    const x = await fakeSender(async (chan) => { await chan.send({ t: 'profiles', items }); await chan.recv().catch(() => {}); });
    assert.equal(x.r.status, 'rejected'); assert.deepEqual(files(x.B), []);
  }
});

test('보내는 쪽/받는 쪽이 확인에서 거부하면 아무것도 전달되지 않음', async () => {
  const A = mkStore([['work', cred(TOK, 1)]]), B = mkStore();
  let q = await pair({ lArgs: ['export', '--host', '127.0.0.1'], cArgs: ['import'], lStore: A, cStore: B, lIo: { confirm: async () => false } });
  assert.equal(q.r[0].status, 'rejected'); assert.deepEqual(files(B), []);
  q = await pair({ lArgs: ['export', '--host', '127.0.0.1'], cArgs: ['import'], lStore: A, cStore: B, cIo: { confirm: async () => false } });
  assert.deepEqual(files(B), []); assert.ok(q.lLog.some(l => /취소\s+work/.test(l)));
  const C = mkStore(); // 같은 방향끼리는 거부
  q = await pair({ lArgs: ['export', '--host', '127.0.0.1'], cArgs: ['export', '--connect'], lStore: A, cStore: mkStore([['w', cred('z', 1)]]) });
  assert.ok(q.r.some(x => x.status === 'rejected'));
});

test('비대화형(파이프) stdin 은 네트워크를 열기 전에 거부, 코드는 인자로 받지 않음', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vsyncn-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  const run = (...a) => spawnSync(process.execPath, [LAUNCHER, 'sync', ...a], { cwd: home, env, encoding: 'utf8', input: 'y\nCODE\n', timeout: 20000 });
  for (const a of [['export'], ['import'], ['import', '--listen'], ['export', '--connect']]) { const r = run(...a); assert.notEqual(r.status, 0, a.join(' ')); assert.match(r.stderr, /TTY/); assert.ok(!/일회용 코드/.test(r.stdout)); }
  assert.match(run('import', 'ABCDE-FGHIJ').stderr, /인자를 받지 않/);
  assert.match(run('import', '--code', 'X').stderr, /알 수 없는 옵션/);
  assert.match(run('import', '--yes').stderr, /알 수 없는 옵션/); // sync 에는 --yes 가 없다
  assert.match(run('--help').stdout, /void sync/);
});

// ── 서로 다른 HOME 의 두 프로세스(가짜 TTY) ──────────────────
const PTY = path.join(__dirname, '..', 'test-fixtures', 'pty_run.py');
const HAVE_PTY = POSIX && spawnSync('python3', ['-c', 'import pty']).status === 0;
function proc(home, outFile, steps, args) {
  const spec = { out: outFile, timeout: 40, steps, env: { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), NO_COLOR: '1' }, cwd: home };
  const p = spawn('python3', ['-X', 'utf8', '-I', PTY, JSON.stringify(spec), '--', process.execPath, LAUNCHER, 'sync', ...args], { stdio: 'ignore' });
  return new Promise(res => p.on('exit', c => res(c)));
}
function homeWith(profiles) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vsyncp-')); const cfg = path.join(home, '.config', 'void-launcher'); fs.mkdirSync(cfg, { recursive: true });
  const list = profiles.map(([n, c]) => { const d = path.join(home, `.claude-${n}`); fs.mkdirSync(d); fs.writeFileSync(path.join(d, '.credentials.json'), c); return { name: n, toolCommand: 'claude', configDir: d }; });
  fs.writeFileSync(path.join(cfg, 'sessions.json'), JSON.stringify(list)); return home;
}
for (const reverse of [false, true]) {
  test(`두 프로세스 왕복 (${reverse ? 'import --listen ↔ export --connect' : 'export ↔ import'})`, { skip: !HAVE_PTY }, async () => {
    const A = homeWith([['work', cred(TOK, 500)]]), B = homeWith([]);
    const la = path.join(A, 'log.txt'), lb = path.join(B, 'log.txt');
    const codeStep = (file) => ({ expect: '코드 입력', send_file: file, regex: '1회 연결\\): ([0-9A-Z-]+)' });
    const Y = { expect: '계속? [y/N]', send: 'y\n' };
    const pe = proc(A, la, reverse ? [codeStep(lb), Y] : [Y], reverse ? ['export', '--connect'] : ['export']);
    const pi = proc(B, lb, reverse ? [Y] : [codeStep(la), Y], reverse ? ['import', '--listen'] : ['import']);
    const codes = await Promise.all([pe, pi]);
    const out = fs.readFileSync(la, 'utf8') + fs.readFileSync(lb, 'utf8');
    assert.deepEqual(codes, [0, 0], out);
    assert.deepEqual(fs.readFileSync(path.join(B, '.claude-work', '.credentials.json')), cred(TOK, 500));
    assert.match(fs.readFileSync(path.join(B, '.config', 'void-launcher', 'sessions.json'), 'utf8'), /"name": "work"/);
    assert.ok(!out.includes(TOK));
    if (POSIX) assert.equal(fs.statSync(path.join(B, '.claude-work', '.credentials.json')).mode & 0o777, 0o600);
  });
}

test('--ssh: 터널 안으로 연결해 왕복, 터널 실패/잘못된 사용은 거부', async () => {
  // 실제 ssh 대신 -L local:host:remote 를 그대로 중계하는 스텁
  const stub = "const [,l,h,r]=process.argv[process.argv.indexOf('-L')+1].split(':');require('net').createServer(c=>{const u=require('net').connect(+r,h);c.pipe(u);u.pipe(c);c.on('error',()=>{});u.on('error',()=>{})}).listen(+l,'127.0.0.1')";
  const tunnelOpts = { command: process.execPath, prefixArgs: ['-e', stub, '--'] };
  const A = mkStore([['work', cred(TOK, 100)]]), B = mkStore(); let code;
  const got = new Promise(res => { code = res; });
  const lp = S.cli(['import', '--listen', '--host', '127.0.0.1'], { store: B, io: yes(), log: m => { const x = /1회 연결\): ([0-9A-Z-]+)/.exec(m); if (x) code(x[1]); } });
  const io = { ...yes(), askSecret: () => got };
  await Promise.all([lp, S.cli(['export', '--connect', '--ssh', 'pc'], { store: A, io, log() {}, tunnelOpts })]);
  assert.deepEqual(files(B), ['.claude-work']);
  const c = S.encodeCode(Buffer.alloc(16), 9, ['127.0.0.1']), io2 = { ...yes(), askSecret: async () => c };
  await assert.rejects(S.cli(['import', '--ssh', 'pc'], { store: B, io: io2, log() {}, tunnelOpts: { command: process.execPath, prefixArgs: ['-e', 'process.exit(255)', '--'] } }), /SSH 터널/);
  await assert.rejects(S.cli(['import', '--ssh', '-oProxyCommand=x'], { store: B, io: io2, log() {} }), /--ssh 대상 형식/);
  await assert.rejects(S.cli(['export', '--ssh', 'pc'], { store: A, io: io2, log() {} }), /입력하는 쪽/);
});
