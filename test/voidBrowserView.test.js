'use strict';
// void browser view — 가짜 Xvnc/WM/크롬(test-fixtures/browser-view)·temp dir 만 사용. 실제 프로필/로그인/디스플레이 없음.
const test = require('node:test');
const linuxTest = process.platform === 'linux' ? test : test.skip; // /proc, shebang stubs, Xvnc
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vv-t-'));
const RUN = tmp();
const XDG = tmp();
const FIX = path.join(__dirname, '..', 'test-fixtures', 'browser-view');
const LINK_FIX = path.join(__dirname, '..', 'test-fixtures', 'browser-link');
process.env.VOID_BROWSER_RUN_BASE = RUN;
process.env.XDG_CONFIG_HOME = XDG;
process.env.VOID_VIEW_XVNC = path.join(FIX, 'stubXvnc.js');
process.env.VOID_VIEW_WM = path.join(FIX, 'stubWm.js');
process.env.VOID_BROWSER_BIN = path.join(FIX, 'stubViewBrowser.js');
process.env.STUB_LOG = path.join(tmp(), 'browser.log');
const vb = require('../lib/voidBrowser');
const store = require('../lib/voidBrowserStore');
const view = require('../lib/voidBrowserView');
const link = require('../lib/voidBrowserLink');
const PASS = 'correct horse battery';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => view.alive(pid);
const left = () => fs.readdirSync(RUN).filter(d => d.startsWith('void-view-') || d.startsWith('void-browser-'));
const stateOf = (root, name) => JSON.parse(fs.readFileSync(path.join(root, name, 'state.json'), 'utf8'));
async function newRoot(names = ['p']) {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  for (const n of names) await vb.create(n, { root });
  return root;
}
const tokenOf = (v) => new URL(v.info.url).hash.slice(3);
const portOf = (v) => v.info.port;

// 로우레벨 HTTP — Host/Origin/Cookie 를 마음대로 지정
function req(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    r.on('error', reject); r.end(body);
  });
}
async function login(v) { // 토큰 → 쿠키 교환 (브라우저가 하는 일)
  const port = portOf(v);
  const r = await req(port, { method: 'POST', url: '/auth', headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'text/plain' }, body: tokenOf(v) });
  assert.equal(r.status, 204);
  return r.headers['set-cookie'][0].split(';')[0];
}
function wsOpen(port, { cookie, origin = `http://127.0.0.1:${port}`, host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve) => {
    const headers = { Host: host }; if (cookie) headers.Cookie = cookie; if (origin !== null) headers.Origin = origin;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['binary'], { headers });
    ws.on('open', () => resolve({ ok: true, ws }));
    ws.on('unexpected-response', (_q, res) => resolve({ ok: false, status: res.statusCode }));
    ws.on('error', () => {});
  });
}
const firstMsg = (ws) => new Promise(r => ws.once('message', (d) => r(d.toString())));

test('deps: missing packages → one exact apt command; override paths satisfy; fonts alone are not fatal', () => {
  const none = view.checkDeps({ env: { PATH: '/nonexistent' }, cjk: true });
  assert.deepEqual(none.missing, ['tigervnc-standalone-server', 'openbox']);
  assert.equal(view.aptLine(none.missing), 'sudo apt install tigervnc-standalone-server openbox');
  assert.throws(() => view.requireDeps({ env: { PATH: '/nonexistent' }, cjk: false }),
    /sudo apt install tigervnc-standalone-server openbox fonts-noto-cjk/);
  const ok = view.checkDeps({ env: { VOID_VIEW_XVNC: process.env.VOID_VIEW_XVNC, VOID_VIEW_WM: process.env.VOID_VIEW_WM }, cjk: true });
  assert.deepEqual(ok.missing, []);
  assert.doesNotThrow(() => view.requireDeps({ env: { VOID_VIEW_XVNC: process.env.VOID_VIEW_XVNC, VOID_VIEW_WM: process.env.VOID_VIEW_WM }, cjk: false })); // 폰트만 없음 = 경고
  const noXkb = view.checkDeps({ env: { PATH: '/bin' }, exists: (p) => p !== '/usr/bin/xkbcomp', find: (c) => (c === 'Xvnc' || c === 'openbox' ? '/x/' + c : null), cjk: true });
  assert.deepEqual(noXkb.missing, ['x11-xkb-utils']);
});

test('unsupported platform: one-line message, nothing started', async () => {
  const d = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const lines = []; const log = console.log; console.log = (m) => lines.push(m);
  try { await view.cli('p', [], {}); } finally { console.log = log; Object.defineProperty(process, 'platform', d); }
  assert.equal(lines.length, 1); assert.match(lines[0], /Linux\/WSL/);
  assert.deepEqual(left(), []);
});

linuxTest('relay: loopback-only bind; token/cookie/Host/Origin enforcement; headers; no external assets', async () => {
  const root = await newRoot();
  const v = await view.open('p', { root });
  try {
    const port = portOf(v);
    const addr = v.relay.address();
    assert.equal(addr.address, '127.0.0.1');
    for (const ifs of Object.values(os.networkInterfaces())) for (const i of ifs) { // 외부 인터페이스로는 안 열린다
      if (i.family === 'IPv4' && !i.internal) await assert.rejects(new Promise((res, rej) => { const s = net.connect(port, i.address, () => { s.destroy(); res(); }); s.on('error', rej); }));
    }
    const args = JSON.parse(fs.readFileSync(path.join(stateOf(root, 'p').view.dir, 'args.json'), 'utf8'));
    for (const [a, b] of [['-nolisten', 'tcp'], ['-rfbport', '0']]) assert.equal(args[args.indexOf(a) + 1], b);
    assert.ok(args.includes('-rfbunixpath') && args.includes('-auth'));

    const cookieName = `void_view_${port}`;
    assert.equal((await req(port, { url: '/' })).status, 200); // 부트스트랩 페이지는 비밀 없음
    assert.equal((await req(port, { url: '/v' })).status, 401); // 쿠키 없이는 화면 페이지/자산 불가
    assert.equal((await req(port, { url: '/novnc/core/rfb.js' })).status, 401);
    // 잘못된 토큰 / 교차 출처 /auth
    const bad = await req(port, { method: 'POST', url: '/auth', headers: { Origin: `http://127.0.0.1:${port}` }, body: tokenOf(v) + 'x' });
    assert.equal(bad.status, 403); assert.equal(bad.headers['set-cookie'], undefined);
    const xs = await req(port, { method: 'POST', url: '/auth', headers: { Origin: 'http://evil.example' }, body: tokenOf(v) });
    assert.equal(xs.status, 403);
    const noOrigin = await req(port, { method: 'POST', url: '/auth', body: tokenOf(v) });
    assert.equal(noOrigin.status, 403);
    // DNS rebinding: Host 가 loopback 이 아니면 전부 거부 (토큰이 맞아도)
    for (const u of ['/', '/boot.js', '/v']) assert.equal((await req(port, { url: u, headers: { Host: `evil.example:${port}` } })).status, 421);
    assert.equal((await req(port, { method: 'POST', url: '/auth', headers: { Host: `evil.example:${port}`, Origin: `http://evil.example:${port}` }, body: tokenOf(v) })).status, 421);

    const cookie = await login(v);
    assert.match(cookie, new RegExp(`^${cookieName}=`));
    const raw = (await req(port, { method: 'POST', url: '/auth', headers: { Origin: `http://127.0.0.1:${port}` }, body: tokenOf(v) })).headers['set-cookie'][0];
    assert.match(raw, /HttpOnly/); assert.match(raw, /SameSite=Strict/);
    assert.equal(raw.includes(tokenOf(v)), false); // 쿠키 값은 링크 토큰과 다른 비밀
    assert.equal((await req(port, { url: '/v', headers: { Cookie: cookie + 'x' } })).status, 401);
    for (const u of ['/v', '/v.js', '/v.css', '/boot.js', '/', '/novnc/core/rfb.js']) {
      const r = await req(port, { url: u, headers: { Cookie: cookie } });
      assert.equal(r.status, 200, u);
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      assert.match(r.headers['content-security-policy'], /default-src 'none'/);
      assert.match(r.headers['content-security-policy'], /script-src 'self'/);
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.body.includes(tokenOf(v)), false);
      if (!u.startsWith('/novnc/')) assert.equal(/https?:\/\//.test(r.body), false, `외부 URL 없음: ${u}`);
    }
    assert.equal((await req(port, { url: '/novnc/..%2f..%2fpackage.json', headers: { Cookie: cookie } })).status, 404);
    assert.equal((await req(port, { url: '/novnc/%2e%2e/%2e%2e/package.json', headers: { Cookie: cookie } })).status, 404);

    // WebSocket: 쿠키 없음 401 / Origin 없음·교차 출처 403 / Host 이상 421 / 정상은 RFB 배너 릴레이
    assert.equal((await wsOpen(port)).status, 401);
    assert.equal((await wsOpen(port, { cookie, origin: null })).status, 403);
    assert.equal((await wsOpen(port, { cookie, origin: 'http://evil.example' })).status, 403);
    assert.equal((await wsOpen(port, { cookie, host: 'evil.example', origin: 'http://evil.example' })).status, 421);
    const good = await wsOpen(port, { cookie });
    assert.equal(good.ok, true);
    assert.equal(await firstMsg(good.ws), 'RFB 003.008\n');
    good.ws.close();
  } finally { await v.stop(); }
  assert.deepEqual(left(), []);
});

linuxTest('lifecycle: view start → CDP off, display env on the browser → stop tears down everything (no Xvnc/WM/sockets/plaintext left)', async () => {
  const root = await newRoot();
  process.env.STUB_BROWSER_INFO = path.join(tmp(), 'info.json');
  const v = await view.open('p', { root });
  try {
    await sleep(500);
    const st = stateOf(root, 'p');
    assert.equal(st.port, null); // CDP 꺼짐
    assert.ok(st.view && st.view.dir.startsWith(RUN));
    const info = JSON.parse(fs.readFileSync(process.env.STUB_BROWSER_INFO, 'utf8'));
    assert.equal(info.env.DISPLAY, `:${st.view.display}`);
    assert.equal(info.env.XAUTHORITY, path.join(st.view.dir, 'xauth'));
    assert.equal(info.env.WAYLAND_DISPLAY, undefined);
    assert.ok(info.argv.includes('--ozone-platform=x11'));
    assert.equal(info.argv.some(a => a.startsWith('--remote-debugging')), false);
    const args = JSON.parse(fs.readFileSync(path.join(st.view.dir, 'args.json'), 'utf8'));
    assert.equal(args[args.indexOf('-nolisten') + 1], 'tcp'); assert.equal(args[args.indexOf('-rfbport') + 1], '0');
    assert.equal(fs.statSync(st.view.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(st.view.dir, 'xauth')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(st.view.dir, 'xauth')).size > 20, true);
    assert.ok(alive(st.view.xvnc) && alive(st.view.wm) && alive(st.pid));
    assert.match(view.instructions(v), /ssh -N -L \d+:127\.0\.0\.1:\d+ \S+@\S+/);
    assert.match(view.instructions(v, {}), /<서버주소>/); // 주소를 모를 때는 placeholder + 안내
    assert.match(view.instructions(v, {}), /평소 이 서버에 SSH 접속할 때 쓰는 것과 같은 호스트/);
    var s = st;
  } finally { await v.stop(); }
  assert.equal(alive(s.view.xvnc), false); assert.equal(alive(s.view.wm), false); assert.equal(alive(s.pid), false);
  assert.equal(fs.existsSync(s.view.dir), false);
  assert.deepEqual(left(), []);
  assert.equal(fs.existsSync(path.join(root, 'p', 'state.json')), false);
  await assert.rejects(req(v.info.port), /ECONNREFUSED/); // 페이지도 내려감
  delete process.env.STUB_BROWSER_INFO;
});

linuxTest('teardown when the browser dies on its own (window closed / crash) and via `stop` from another path', async () => {
  const root = await newRoot();
  const v = await view.open('p', { root });
  const st = stateOf(root, 'p');
  process.kill(st.pid, 'SIGKILL'); // 크롬이 갑자기 죽음
  await Promise.race([v.done, sleep(8000)]);
  assert.equal(alive(st.view.xvnc), false); assert.equal(alive(st.view.wm), false);
  assert.deepEqual(left(), []);
  // `void browser stop`(stop.req 경로)
  const v2 = await view.open('p', { root });
  const st2 = stateOf(root, 'p');
  fs.writeFileSync(path.join(root, 'p', 'stop.req'), '1');
  await Promise.race([v2.done, sleep(8000)]);
  assert.equal(alive(st2.view.xvnc), false); assert.equal(alive(st2.pid), false);
  assert.deepEqual(left(), []);
});

function runDriver(root, mode) {
  const child = spawn(process.execPath, [path.join(FIX, 'driver.js'), root, 'p', mode], { env: { ...process.env, XDG_CONFIG_HOME: XDG }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const ready = new Promise((res, rej) => { const t = setInterval(() => { if (/ssh -N -L|READY/.test(out)) { clearInterval(t); res(); } if (child.exitCode !== null) { clearInterval(t); rej(new Error(out)); } }, 50); });
  const exited = new Promise(r => child.on('exit', (code, sig) => r({ code, sig })));
  return { child, ready, exited, out: () => out };
}

linuxTest('Ctrl-C (SIGINT) and SIGTERM on the supervising void process: clean stop, re-encrypted, nothing left', async () => {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const root = path.join(XDG, 'void-launcher', 'browsers'); fs.mkdirSync(root, { recursive: true });
    store.lock(); store.unlock(root, PASS);
    if (!fs.existsSync(path.join(root, 'p'))) await vb.create('p', { root });
    const d = runDriver(root, 'cli'); await d.ready;
    const st = stateOf(root, 'p');
    assert.match(d.out(), /ssh -N -L \d+:127\.0\.0\.1:\d+/); assert.match(d.out(), /http:\/\/127\.0\.0\.1:\d+\/#t=/);
    d.child.kill(sig);
    const r = await d.exited;
    if (sig === 'SIGINT') { assert.equal(r.code, 0); assert.match(d.out(), /재암호화 완료/); } else assert.equal(r.code, 128);
    assert.equal(alive(st.view.xvnc), false); assert.equal(alive(st.view.wm), false); assert.equal(alive(st.pid), false);
    assert.deepEqual(left(), [], sig);
    assert.equal(fs.existsSync(path.join(root, 'p', 'state.json')), false);
    store.wipe(store.prepare(root, 'p')); // 아카이브가 여전히 열린다 (prepare 가 만든 평문은 즉시 삭제)
  }
});

linuxTest('void process SIGKILLed: orphans are swept (sweepOrphans) and recover() re-encrypts + removes the view dir', async () => {
  const root = path.join(XDG, 'void-launcher', 'browsers');
  store.lock(); store.unlock(root, PASS);
  const d = runDriver(root, 'open'); await d.ready;
  const st = stateOf(root, 'p');
  d.child.kill('SIGKILL'); await d.exited;
  assert.ok(alive(st.view.xvnc) && alive(st.view.wm) && alive(st.pid)); // 고아가 남아 있다
  assert.equal(view.sweepOrphans(), 1); // 감독자 사망 → Xvnc/WM/소켓 dir 정리
  assert.equal(alive(st.view.xvnc), false); assert.equal(alive(st.view.wm), false); assert.equal(fs.existsSync(st.view.dir), false);
  assert.equal((await vb.status('p', { root })).stale, true);
  assert.equal(await vb.recover('p', { root }), 're-encrypted'); // 크롬 종료 + 평문 재암호화
  assert.equal(alive(st.pid), false);
  assert.deepEqual(left(), []);
});

linuxTest('Xvnc that cannot start: clear error, nothing left, profile not left running', async () => {
  const root = await newRoot();
  process.env.STUB_XVNC_FAIL = '1';
  try { await assert.rejects(view.open('p', { root }), /Xvnc 가 시작되지 않았습니다.*Fatal server error/); } finally { delete process.env.STUB_XVNC_FAIL; }
  assert.deepEqual(left(), []);
  assert.equal((await vb.status('p', { root })).running, false);
});

linuxTest('missing dependency: open() refuses with the exact apt command', async () => {
  const root = await newRoot();
  const keep = { x: process.env.VOID_VIEW_XVNC, w: process.env.VOID_VIEW_WM, p: process.env.PATH };
  delete process.env.VOID_VIEW_XVNC; delete process.env.VOID_VIEW_WM; process.env.PATH = '/nonexistent';
  try { await assert.rejects(view.open('p', { root }), /sudo apt install tigervnc-standalone-server openbox/); }
  finally { process.env.VOID_VIEW_XVNC = keep.x; process.env.VOID_VIEW_WM = keep.w; process.env.PATH = keep.p; }
  assert.deepEqual(left(), []);
});

linuxTest('already running elsewhere: cannot be moved — refused unless the owner confirms a clean restart; never two instances', async () => {
  const root = await newRoot();
  await vb.start('p', { root, headless: true, bin: path.join(LINK_FIX, 'stubBrowser.js') });
  const old = stateOf(root, 'p');
  let asked = '';
  await assert.rejects(view.open('p', { root, confirm: async (m) => { asked = m; return false; } }), /이미 실행 중이라 원격 보기를 시작하지 않았습니다/);
  assert.match(asked, /옮길 수 없습니다/);
  assert.equal(alive(old.pid), true); assert.equal((await vb.status('p', { root })).running, true);
  assert.deepEqual(left().filter(d => d.startsWith('void-view-')), []); // 디스플레이를 만들지도 않음
  await assert.rejects(view.open('p', { root }), /이미 실행 중/); // confirm 없으면 거부
  const v = await view.open('p', { root, confirm: async () => true }); // 정상 종료 후 view 로 재시작
  try {
    assert.equal(alive(old.pid), false);
    const now = stateOf(root, 'p');
    assert.ok(now.view && now.pid !== old.pid && alive(now.pid));
    const again = await view.open('p', { root }); // 같은 프로세스의 view 는 그대로 돌려준다 (두 번째 크롬/Xvnc 없음)
    assert.equal(again.already, true); assert.equal(again.info.url, v.info.url); assert.equal(stateOf(root, 'p').pid, now.pid);
  } finally { await v.stop(); }
  assert.deepEqual(left(), []);
});

linuxTest('viewer disconnect keeps the browser running; reconnect with the same link; newest viewer replaces the old one', async () => {
  const root = await newRoot();
  const v = await view.open('p', { root });
  try {
    const port = portOf(v); const cookie = await login(v); const pid = stateOf(root, 'p').pid;
    const a = await wsOpen(port, { cookie }); assert.equal(await firstMsg(a.ws), 'RFB 003.008\n');
    assert.equal(v.relay.connected(), true);
    a.ws.terminate(); // 터널이 끊김
    await sleep(300);
    assert.equal(v.relay.connected(), false); assert.equal(alive(pid), true); assert.equal((await vb.status('p', { root })).running, true);
    const b = await wsOpen(port, { cookie }); assert.equal(await firstMsg(b.ws), 'RFB 003.008\n'); // 같은 링크/쿠키로 재접속
    const closed = new Promise(r => b.ws.on('close', (code, reason) => r([code, reason.toString()])));
    const c2 = await wsOpen(port, { cookie }); assert.equal(await firstMsg(c2.ws), 'RFB 003.008\n');
    assert.deepEqual(await closed, [1000, 'replaced']); // 활성 뷰어는 1개
    assert.equal(v.relay.connected(), true);
    c2.ws.close();
    // 새 토큰 없이도 /auth 를 다시 하면(브라우저를 새로 열어도) 같은 링크로 들어온다
    assert.match(await login(v), /^void_view_/);
  } finally { await v.stop(); }
});

linuxTest('waitConnected: ok when a viewer connects; timeout / cancel / closed otherwise', async () => {
  const root = await newRoot();
  const v = await view.open('p', { root });
  try {
    assert.equal(await v.waitConnected(150), 'timeout');
    const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
    assert.equal(await v.waitConnected(5000, ac.signal), 'cancel');
    const cookie = await login(v);
    setTimeout(async () => { (await wsOpen(portOf(v), { cookie })).ws.on('message', () => {}); }, 100);
    assert.equal(await v.waitConnected(5000), 'ok');
  } finally { await v.stop(); }
  assert.equal(await v.waitConnected(1000), 'closed');
});

// ── 인증 갱신(원격 보기) ────────────────────────────────────────────────────────
const OLD = JSON.stringify({ claudeAiOauth: { accessToken: 'tok-a@x.com#1' } });
async function renewEnv() {
  const root = await newRoot(['b1']);
  const base = tmp(); const configDir = path.join(base, '.claude-s1'); fs.mkdirSync(configDir, { mode: 0o700 });
  const credFile = path.join(configDir, '.credentials.json'); fs.writeFileSync(credFile, OLD, { mode: 0o600 });
  const session = { name: 's1', toolCommand: 'claude', configDir, browser: 'b1' };
  const said = []; const e = { root, base, configDir, credFile, session, said, connectedAt: 0, viewer: null, connectDelay: 300, connect: true };
  e.io = { ask: async () => PASS, yesNo: async () => false, say: async (m) => {
    said.push(m);
    const url = /http:\/\/127\.0\.0\.1:(\d+)\/#t=(\S+)/.exec(m);
    if (url && e.connect) setTimeout(async () => { // "메인 PC 의 브라우저" 가 접속
      const port = Number(url[1]);
      const r = await req(port, { method: 'POST', url: '/auth', headers: { Origin: `http://127.0.0.1:${port}` }, body: url[2] });
      const w = await wsOpen(port, { cookie: r.headers['set-cookie'][0].split(';')[0] }); e.viewer = w.ws; e.connectedAt = Date.now();
    }, e.connectDelay);
  } };
  return e;
}
const renewRemote = (e, o = {}) => link.renewAuth(e.session, { root: e.root, io: e.io, bins: { claude: path.join(LINK_FIX, 'claude') }, bin: path.join(LINK_FIX, 'stubBrowser.js'),
  timeoutMs: 15000, pollMs: 100, inUse: () => false, where: 'remote', ...o });
const safe = (e, r) => {
  assert.equal(r.ok, false); assert.match(r.line, /^변경 없음 \(/);
  assert.equal(fs.readFileSync(e.credFile, 'utf8'), OLD); // byte-identical
  assert.deepEqual(fs.readdirSync(e.configDir).sort(), ['.credentials.json']);
  assert.deepEqual(fs.readdirSync(e.base).filter(d => d.startsWith('.void-auth-')), []);
  assert.deepEqual(left(), []);
};

linuxTest('renewal via remote view: success swaps credential, everything torn down; login (and its time limit) starts only after the viewer connects', async () => {
  const e = await renewEnv(); fs.rmSync(process.env.STUB_LOG, { force: true }); e.connectDelay = 1200;
  const r = await renewRemote(e, { timeoutMs: 15000 });
  assert.deepEqual(r, { ok: true, line: '갱신됨' });
  assert.match(fs.readFileSync(e.credFile, 'utf8'), /tok-a@x\.com#2/);
  const loginAt = Number(/^login (\d+)/m.exec(fs.readFileSync(process.env.STUB_LOG, 'utf8'))[1]);
  assert.ok(loginAt >= e.connectedAt - 50, `login(${loginAt}) must not start before the viewer connected(${e.connectedAt})`);
  assert.match(e.said.join('\n'), /ssh -N -L/);
  assert.equal(e.said.join('').includes('SECRET'), false);
  assert.deepEqual(left(), []);
  assert.equal((await vb.status('b1', { root: e.root })).running, false);
  assert.deepEqual(fs.readdirSync(e.configDir).sort(), ['.credentials.json']);
});

linuxTest('renewal via remote view: every failure leaves the credential byte-identical and tears everything down', async (t) => {
  const cases = {
    'viewer never connects (bounded wait, login never started)': { connect: false, o: { connectTimeoutMs: 600 }, re: /접속 시간 초과/, noLogin: true },
    'cancelled while waiting for the viewer': { connect: false, o: () => { const ac = new AbortController(); setTimeout(() => ac.abort(), 300); return { signal: ac.signal }; }, re: /취소됨/, noLogin: true },
    'login command fails': { mode: 'fail', re: /로그인 명령 실패/ },
    'login ok but no credential': { mode: 'nocred', re: /새 자격증명/ },
    'login hangs → 3-minute limit (shortened) counted from the connection': { mode: 'hang', o: { timeoutMs: 500 }, re: /시간 초과/ },
    'view cannot start (Xvnc fails)': { xvncFail: true, re: /원격 보기 시작 불가.*Xvnc/s },
    'already running elsewhere, owner declines restart': { pre: async (e) => { await vb.start('b1', { root: e.root, headless: true, bin: path.join(LINK_FIX, 'stubBrowser.js') }); }, post: (e) => vb.stop('b1', { root: e.root }), re: /이미 실행 중/, keepProfile: true },
  };
  for (const [name, c] of Object.entries(cases)) {
    await t.test(name, async () => {
      const e = await renewEnv(); e.connect = c.connect !== false; fs.rmSync(process.env.STUB_LOG, { force: true });
      process.env.STUB_MODE = c.mode || 'ok'; if (c.xvncFail) process.env.STUB_XVNC_FAIL = '1';
      try {
        if (c.pre) await c.pre(e);
        const r = await renewRemote(e, typeof c.o === 'function' ? c.o() : c.o);
        if (c.post) await c.post(e);
        if (e.viewer) e.viewer.terminate();
        assert.match(r.line, c.re);
        assert.equal(r.ok, false); assert.equal(fs.readFileSync(e.credFile, 'utf8'), OLD);
        assert.deepEqual(fs.readdirSync(e.configDir).sort(), ['.credentials.json']);
        assert.deepEqual(fs.readdirSync(e.base).filter(d => d.startsWith('.void-auth-')), []);
        assert.deepEqual(left(), []);
        if (c.noLogin) assert.equal(fs.existsSync(process.env.STUB_LOG), false);
        assert.equal((await vb.status('b1', { root: e.root })).running, false);
      } finally { delete process.env.STUB_MODE; delete process.env.STUB_XVNC_FAIL; }
    });
  }
});

linuxTest('renewal local mode is unchanged (where omitted/local never touches the view module)', async () => {
  const e = await renewEnv();
  let touched = false;
  const r = await link.renewAuth(e.session, { root: e.root, io: e.io, bins: { claude: path.join(LINK_FIX, 'claude') }, bin: path.join(LINK_FIX, 'stubBrowser.js'),
    timeoutMs: 15000, pollMs: 100, inUse: () => false, view: new Proxy({}, { get() { touched = true; } }) });
  assert.equal(r.line, '갱신됨'); assert.equal(touched, false);
});
