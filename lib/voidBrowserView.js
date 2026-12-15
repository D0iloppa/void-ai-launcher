'use strict';

// void browser view — 암호화 프로필의 전체 크롬 창을 "다른 PC 의 일반 웹브라우저"에서 쓴다 (SSH 터널 + noVNC).
// 일반 실행 경로는 이 파일을 require 하지 않는다(void browser view / 인증 갱신 원격 보기 / 메뉴에서만).
//
// 구성: Xvnc(가상 디스플레이, unix 소켓) ← void 의 HTTP/WebSocket 릴레이(127.0.0.1 TCP 포트 1개) ← noVNC 페이지.
//   • Xvnc 는 -rfbunixpath(0700 dir 안 소켓) + -rfbport 0 + -nolisten tcp + 자체 xauth 쿠키 → RFB 용 TCP 포트가 없다.
//     (이 sandbox/WSLg 처럼 /tmp/.X11-unix 가 읽기 전용이면 X 클라이언트는 abstract 소켓으로 붙는다 — xauth 쿠키로 보호.)
//   • 크롬은 voidBrowser.start() 가 그대로 띄운다(감독·재암호화·stop.req 모두 기존 코드). CDP 는 켜지 않는다.
//   • 뷰어가 끊겨도 크롬/디스플레이는 유지, 같은 링크로 재접속. 크롬이 끝나면(정지/Ctrl-C/창 닫기/크래시) 전부 정리.
// 보안: 토큰은 URL fragment(#t=) 로만 전달 → POST /auth 로 HttpOnly·SameSite=Strict 쿠키와 교환. 상수시간 비교,
//   Host/Origin 은 loopback 만, 활성 뷰어는 1개(새 접속이 이전 접속을 대체), 외부 자원/Referer 없음, 로그 없음.
// 의존성: 사용자 공간 설치는 하지 않는다 — Xvnc 는 xkbcomp 를 /usr/bin 에서, 키맵 출력을 /var/lib/xkb 에서 찾도록
//   컴파일돼 있어 sudo 없이 신뢰성 있게 옮길 수 없다. 없으면 `sudo apt install ...` 한 줄을 출력한다.
// noVNC 1.6.0 (MPL-2.0, vendor/novnc/ — 수정 없이 core/ + vendor/pako 만 포함, 출처 sha256 은 vendor/novnc/VERSION).

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const vb = require('./voidBrowser');
const store = require('./voidBrowserStore');

const NOVNC = path.join(__dirname, '..', 'vendor', 'novnc');
const supported = () => process.platform === 'linux';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = vb.procAlive; // 좀비는 죽은 것으로 본다 (killTree 는 동기 대기라 이벤트 루프가 수거하지 못한다)
const eq = (a, b) => { // 상수시간 비교 (길이 노출 방지를 위해 해시 후 비교)
  const h = (x) => crypto.createHash('sha256').update(String(x)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};

// ── 의존성 ─────────────────────────────────────────────────────────────────────
function which(cmd, env = process.env) {
  if (cmd.includes('/')) return fs.existsSync(cmd) ? cmd : null;
  for (const d of (env.PATH || '').split(':')) { if (d && fs.existsSync(path.join(d, cmd))) return path.join(d, cmd); }
  return null;
}
// 반환 {xvnc, wm, missing:[apt 패키지], cjk:boolean}. env VOID_VIEW_XVNC / VOID_VIEW_WM 로 경로 지정(테스트/수동 설치용).
function checkDeps({ env = process.env, exists = fs.existsSync, find = which, cjk } = {}) {
  const xvnc = env.VOID_VIEW_XVNC || ['Xvnc', 'Xtigervnc'].map(c => find(c, env)).find(Boolean) || null;
  const wm = env.VOID_VIEW_WM || find('openbox', env) || null;
  const missing = [];
  if (!xvnc || (env.VOID_VIEW_XVNC && !exists(xvnc))) missing.push('tigervnc-standalone-server');
  else if (!env.VOID_VIEW_XVNC && !exists('/usr/bin/xkbcomp')) missing.push('x11-xkb-utils'); // Xvnc 가 이 경로를 고정으로 호출
  if (!wm || (env.VOID_VIEW_WM && !exists(wm))) missing.push('openbox');
  const hasCjk = cjk !== undefined ? cjk : (() => { try { return /./.test(require('child_process').spawnSync('fc-list', [':lang=ko', 'family'], { encoding: 'utf8' }).stdout || ''); } catch { return false; } })();
  if (!hasCjk) missing.push('fonts-noto-cjk');
  return { xvnc, wm, missing, cjk: hasCjk };
}
const aptLine = (missing) => `sudo apt install ${missing.join(' ')}`;
function requireDeps(opts) {
  const d = checkDeps(opts);
  const hard = d.missing.filter(p => p !== 'fonts-noto-cjk');
  if (hard.length) throw new Error(`원격 보기에 필요한 패키지가 없습니다. 아래를 실행한 뒤 다시 시도하세요:\n  ${aptLine(d.missing)}`);
  return d;
}

const RC_XML = `<?xml version="1.0"?><openbox_config xmlns="http://openbox.org/3.4/rc">
<applications><application role="browser"><maximized>yes</maximized><decor>no</decor></application></applications>
<mouse>
<context name="Client"><mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind></context>
<context name="Titlebar"><mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind><mousebind button="Left" action="Drag"><action name="Move"/></mousebind></context>
<context name="Close"><mousebind button="Left" action="Click"><action name="Close"/></mousebind></context>
</mouse></openbox_config>`;

// ── 가상 디스플레이 ────────────────────────────────────────────────────────────
// MIT-MAGIC-COOKIE-1 항목 1개짜리 Xauthority (family=Wild: 어떤 호스트명으로 붙어도 일치).
function xauthEntry(display, cookie) {
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
  const s = (x) => Buffer.concat([u16(x.length), Buffer.from(x)]);
  return Buffer.concat([u16(0xffff), s(''), s(String(display)), s('MIT-MAGIC-COOKIE-1'), u16(cookie.length), cookie]);
}
function displayTaken(n) {
  if (fs.existsSync(`/tmp/.X11-unix/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`)) return true;
  try { return fs.readFileSync('/proc/net/unix', 'utf8').includes(`@/tmp/.X11-unix/X${n}`); } catch { return false; }
}
const readPids = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'pids.json'), 'utf8')); } catch { return {}; } };
const writePids = (dir, p) => fs.writeFileSync(path.join(dir, 'pids.json'), JSON.stringify(p), { mode: 0o600 });

// pid 가 정말 우리가 띄운 프로세스인지(재사용 방지): cmdline/environ 에 우리 dir 이 있어야 한다.
function ours(pid, dir) {
  for (const f of ['cmdline', 'environ']) { try { if (fs.readFileSync(`/proc/${pid}/${f}`).includes(dir)) return true; } catch {} }
  return false;
}
// 동기 정리 — process 'exit' 훅에서도 쓴다. 멱등.
function killTree(view, rmDir = true) {
  for (const k of ['wm', 'xvnc']) { // WM 먼저, Xvnc 나중
    const pid = view[k];
    if (!pid || !alive(pid) || !ours(pid, view.dir)) continue;
    try { process.kill(pid, 'SIGTERM'); } catch {}
    for (let t = 0; t < 3000 && alive(pid); t += 50) sleepSync(50);
    if (alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  if (view.display != null) { // Xvnc 가 SIGKILL 로 죽으면 남는 잠금/소켓 (잠금의 pid 가 죽었을 때만)
    try { const lp = parseInt(fs.readFileSync(`/tmp/.X${view.display}-lock`, 'utf8'), 10); if (!alive(lp)) { fs.rmSync(`/tmp/.X${view.display}-lock`, { force: true }); fs.rmSync(`/tmp/.X11-unix/X${view.display}`, { force: true }); } } catch {}
  }
  if (rmDir && view.dir) {
    // 기록된 pid 밖에서 이 dir(소켓/xauth)을 쓰는 프로세스(WM 자식, 남은 X 클라이언트 등)도 정리한 뒤 삭제하고, 정말 사라졌는지 확인한다.
    vb.killUsers(view.dir, { environ: true });
    for (let i = 0; i < 3; i++) { fs.rmSync(view.dir, { recursive: true, force: true }); if (!fs.existsSync(view.dir)) break; sleepSync(100); }
  }
}
const cleanupOrphan = (view) => { if (view && view.dir && path.basename(view.dir).startsWith('void-view-')) killTree(view); };
// 감독자(void)가 죽어 남은 view dir 정리.
function sweepOrphans(base = store.runBase()) {
  let n = 0;
  try {
    for (const d of fs.readdirSync(base)) {
      const m = /^void-view-(\d+)-/.exec(d);
      if (!m || alive(Number(m[1]))) continue;
      const dir = path.join(base, d);
      try { if (process.getuid && fs.lstatSync(dir).uid !== process.getuid()) continue; } catch { continue; } // 이 사용자 것만
      cleanupOrphan({ dir, ...readPids(dir) }); n++;
    }
  } catch {}
  return n;
}

async function startDisplay({ size = '1280x800', deps }) {
  const dir = fs.mkdtempSync(path.join(store.runBase(), `void-view-${process.pid}-`));
  fs.chmodSync(dir, 0o700);
  const view = { dir, owner: process.pid, display: null, xvnc: null, wm: null };
  try {
    const cookie = crypto.randomBytes(16), xa = path.join(dir, 'xauth'), sock = path.join(dir, 'rfb.sock');
    if (sock.length > 100) throw new Error(`소켓 경로가 너무 깁니다: ${sock}`);
    let up = false;
    for (let tries = 0; tries < 8 && !up; tries++) {
      const n = 100 + crypto.randomInt(0, 400);
      if (displayTaken(n)) continue;
      fs.writeFileSync(xa, xauthEntry(n, cookie), { mode: 0o600 });
      const log = fs.openSync(path.join(dir, 'xvnc.log'), 'w', 0o600);
      const child = spawn(deps.xvnc, [`:${n}`, '-auth', xa, '-nolisten', 'tcp', '-rfbunixpath', sock, '-rfbport', '0',
        '-SecurityTypes', 'None', '-geometry', size, '-depth', '24', '-fp', 'built-ins', '-AcceptSetDesktopSize=1'],
      { stdio: ['ignore', log, log], detached: false });
      fs.closeSync(log);
      view.display = n; view.xvnc = child.pid; writePids(dir, { xvnc: child.pid, wm: null, display: n });
      let dead = false; child.on('exit', () => { dead = true; });
      for (let t = 0; t < 10000 && !dead && !fs.existsSync(sock); t += 50) await sleep(50);
      if (!dead && fs.existsSync(sock)) up = true;
      else { await sleep(100); killTree(view, false); view.xvnc = null; } // 재시도 (dir 은 유지)
    }
    if (!up) throw new Error('Xvnc 가 시작되지 않았습니다 (' + (fs.existsSync(path.join(dir, 'xvnc.log')) ? fs.readFileSync(path.join(dir, 'xvnc.log'), 'utf8').trim().split('\n').slice(-3).join(' | ') : '로그 없음') + ')');
    const env = { ...process.env, DISPLAY: `:${view.display}`, XAUTHORITY: xa };
    delete env.WAYLAND_DISPLAY; delete env.XDG_SESSION_TYPE;
    // openbox: 크롬 메인 창(role=browser)만 장식 없이 화면에 맞춰 최대화(RandR 크기 변경을 따라감).
    // 팝업(OAuth 등)·다이얼로그·메뉴는 그대로 떠서 쓸 수 있고, 팝업은 제목줄(닫기 버튼/이동)을 가진다.
    // 마우스 바인딩은 포커스/이동/닫기만 — 키 바인딩·루트 메뉴 등 WM 자체 조작은 없다.
    const rc = path.join(dir, 'rc.xml');
    fs.writeFileSync(rc, RC_XML, { mode: 0o600 });
    const wm = spawn(deps.wm, ['--config-file', rc, '--sm-disable'], { env, stdio: 'ignore' });
    wm.on('error', () => {});
    view.wm = wm.pid; writePids(dir, { xvnc: view.xvnc, wm: wm.pid, display: view.display });
    return { view, sock, env, size };
  } catch (e) { killTree(view); throw e; }
}

// ── HTTP/WebSocket 릴레이 ──────────────────────────────────────────────────────
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const hostName = (h) => { const m = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(h || ''); return m ? m[1].toLowerCase() : null; };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MIME = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8' };

const BOOT_HTML = '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>void browser view</title><body><p id="m">연결 중…</p><script src="/boot.js"></script></body></html>';
const BOOT_JS = `(async () => {
  const t = new URLSearchParams(location.hash.slice(1)).get('t');
  if (!t) { location.replace('/v'); return; }
  try {
    const r = await fetch('/auth', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: t, credentials: 'same-origin' });
    if (r.status === 204) { history.replaceState(null, '', '/'); location.replace('/v'); return; }
  } catch (e) {}
  document.getElementById('m').textContent = '링크가 올바르지 않거나 세션이 끝났습니다. 터미널에 표시된 전체 링크(#t=… 포함)를 여세요.';
})();
`;
const VIEW_HTML = '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><title>void browser view</title><link rel="stylesheet" href="/v.css"><body><div id="screen"></div><div id="bar"><span id="st">연결 중…</span><button id="tg" type="button">한글/붙여넣기</button><button id="rc" type="button">재연결</button></div><div id="pb" hidden><textarea id="pt" rows="4" placeholder="여기에 한글을 입력하거나 붙여넣은 뒤 아래 버튼. 원격에서 복사한 텍스트도 여기에 나타납니다."></textarea><div><button id="ty" type="button">원격에 입력(타이핑)</button><button id="cb" type="button">원격 클립보드로</button><button id="cl" type="button">지우기</button></div></div><script type="module" src="/v.js"></script></body></html>';
const VIEW_CSS = `html,body{margin:0;height:100%;background:#202124;color:#eee;font:13px sans-serif;overflow:hidden}
#screen{position:fixed;inset:0}
#bar{position:fixed;left:8px;bottom:8px;z-index:9;display:flex;gap:6px;align-items:center;background:#000a;padding:4px 8px;border-radius:6px;opacity:.55}
#bar:hover{opacity:1}
#pb{position:fixed;left:8px;bottom:44px;z-index:9;width:min(420px,90vw);background:#000d;padding:8px;border-radius:6px}
#pb[hidden]{display:none}
#pt{width:100%;box-sizing:border-box;font-size:15px}
button{font:inherit}
`;
const VIEW_JS = `import RFB from '/novnc/core/rfb.js';
const $ = (id) => document.getElementById(id);
let rfb = null, timer = null, fails = 0;
const st = (t) => { $('st').textContent = t; };
function connect() {
  clearTimeout(timer); if (rfb) { try { rfb.disconnect(); } catch (e) {} }
  $('screen').textContent = '';
  let ok = false;
  rfb = new RFB($('screen'), (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws', { wsProtocols: ['binary'] });
  rfb.scaleViewport = false; rfb.clipViewport = false; rfb.resizeSession = true; rfb.focusOnClick = true;
  rfb.addEventListener('connect', () => { ok = true; fails = 0; st('연결됨'); rfb.focus(); });
  rfb.addEventListener('clipboard', (e) => { $('pt').value = e.detail.text; });
  rfb.addEventListener('disconnect', (e) => {
    if (e.detail.clean) { st('끊김 (다른 창에서 접속했거나 종료됨)'); return; }
    fails = ok ? 1 : fails + 1;
    if (fails > 30) { st('서버에 연결할 수 없습니다 (프로필이 종료되었을 수 있음)'); return; }
    st('연결 끊김 — 재연결 중…'); timer = setTimeout(connect, 2000);
  });
}
const keysym = (cp) => (cp === 10 ? 0xff0d : cp === 9 ? 0xff09 : cp < 0x100 ? cp : 0x1000000 + cp);
$('tg').onclick = () => { $('pb').hidden = !$('pb').hidden; if ($('pb').hidden && rfb) rfb.focus(); else $('pt').focus(); };
$('rc').onclick = () => { fails = 0; connect(); };
$('cl').onclick = () => { $('pt').value = ''; $('pt').focus(); };
$('cb').onclick = () => { rfb.clipboardPasteFrom($('pt').value); st('원격 클립보드에 보냄 (원격에서 Ctrl+V)'); };
$('ty').onclick = () => { // IME 조합 문제를 피하는 경로: 로컬 텍스트 상자(조합 정상) → 완성된 글자를 유니코드 keysym 으로 전송
  const text = $('pt').value; rfb.clipboardPasteFrom(text);
  for (const ch of text) rfb.sendKey(keysym(ch.codePointAt(0)), null);
  $('pt').value = ''; rfb.focus();
};
connect();
`;

// 순수 요청 판정 — HTTP/WS 양쪽이 공유한다. 반환: null(통과) 또는 [status, 메시지].
function checkRequest(req, { port, token, cookieName, cookie, needCookie, ws, auth }) {
  const hn = hostName(req.headers.host);
  if (!hn || !LOOPBACK.has(hn)) return [421, 'bad host'];
  const origin = req.headers.origin;
  if (ws || auth || origin) {
    // 브라우저가 보내는 Origin 은 요청한 Host 와 같은 출처여야 한다 (교차 사이트 WebSocket 하이재킹/CSRF 차단).
    if (!origin || origin !== `http://${req.headers.host}`) return [403, 'bad origin'];
  }
  if (needCookie) {
    const got = (req.headers.cookie || '').split(/;\s*/).map(c => c.split('=')).find(([k]) => k === cookieName);
    if (!got || !eq(got.slice(1).join('='), cookie)) return [401, 'unauthorized'];
  }
  return null;
}

function createRelay({ sock, token, port = 0 }) {
  const { WebSocketServer, createWebSocketStream } = require('ws');
  const ev = new EventEmitter();
  const cookie = crypto.randomBytes(32).toString('base64url');
  const state = { port: 0, viewer: null, ever: false };
  const cookieName = () => `void_view_${state.port}`; // 쿠키는 포트별로 격리되지 않으므로 이름에 포트를 넣는다
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 8 << 20, handleProtocols: (ps) => (ps.has('binary') ? 'binary' : false) });
  const send = (res, code, type, body, extra = {}) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': CSP, 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin', ...extra });
    res.end(body);
  };
  const ctx = (extra) => ({ port: state.port, token, cookieName: cookieName(), cookie, ...extra });

  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    const isAuth = url === '/auth' && req.method === 'POST';
    const open = (url === '/' || url === '/boot.js') && req.method === 'GET';
    const bad = checkRequest(req, ctx({ needCookie: !open && !isAuth, auth: isAuth }));
    if (bad) return send(res, bad[0], 'text/plain; charset=utf-8', bad[1] === 'unauthorized' ? '링크가 필요합니다. 터미널에 표시된 링크(#t=…)로 여세요.' : bad[1]);
    if (isAuth) {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 512) req.destroy(); });
      req.on('end', () => {
        if (!eq(body, token)) return send(res, 403, 'text/plain; charset=utf-8', 'bad token');
        send(res, 204, 'text/plain', '', { 'Set-Cookie': `${cookieName()}=${cookie}; HttpOnly; SameSite=Strict; Path=/` });
      });
      return;
    }
    if (req.method !== 'GET') return send(res, 405, 'text/plain', 'method not allowed');
    const page = { '/': [BOOT_HTML, '.html'], '/boot.js': [BOOT_JS, '.js'], '/v': [VIEW_HTML, '.html'], '/v.js': [VIEW_JS, '.js'], '/v.css': [VIEW_CSS, '.css'] }[url];
    if (page) return send(res, 200, MIME[page[1]], page[0]);
    if (url.startsWith('/novnc/')) { // vendor/novnc 아래 .js 만 (경로 이탈 차단)
      let rel; try { rel = decodeURIComponent(url.slice(7)); } catch { rel = ''; }
      const file = path.resolve(NOVNC, rel);
      if (file.startsWith(NOVNC + path.sep) && file.endsWith('.js')) {
        try { return send(res, 200, MIME['.js'], fs.readFileSync(file)); } catch {}
      }
    }
    send(res, 404, 'text/plain', 'not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const bad = (req.url || '').split('?')[0] !== '/ws' ? [404, 'not found'] : checkRequest(req, ctx({ needCookie: true, ws: true }));
    if (bad) { socket.end(`HTTP/1.1 ${bad[0]} ${http.STATUS_CODES[bad[0]] || 'Error'}\r\nConnection: close\r\n\r\n`); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (state.viewer) { try { state.viewer.close(1000, 'replaced'); } catch {} } // 활성 뷰어 1개 — 새 접속이 이전 접속을 대체
      const rfb = net.connect(sock);
      const me = { ws, rfb };
      state.viewer = ws; state.ever = true;
      const stream = createWebSocketStream(ws);
      stream.on('error', () => rfb.destroy()); rfb.on('error', () => ws.terminate());
      rfb.pipe(stream); stream.pipe(rfb);
      rfb.on('connect', () => ev.emit('viewer'));
      const end = () => {
        rfb.destroy();
        if (ws.readyState === ws.OPEN) ws.close(1011, 'display closed'); else ws.terminate();
        if (state.viewer === ws) { state.viewer = null; ev.emit('gone'); }
      };
      ws.on('close', end); rfb.on('close', end);
      me.ws.on('error', () => {});
    });
  });

  return {
    ev, state, token,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error(`포트 ${port} 가 이미 사용 중입니다 (--port 로 다른 포트를 고르세요).`) : e));
      server.listen(port, '127.0.0.1', () => { state.port = server.address().port; resolve(state.port); });
    }),
    connected: () => !!state.viewer,
    address: () => server.address(),
    close: () => new Promise((resolve) => {
      for (const c of wss.clients) c.terminate();
      server.close(() => resolve()); server.closeAllConnections();
    }),
  };
}

// ── 세션 ───────────────────────────────────────────────────────────────────────
const views = new Map(); // name → {info, relay, view(디스플레이), env, done, stop(), waitConnected()}

function sshLine(port, { env = process.env, user = os.userInfo().username } = {}) {
  const parts = (env.SSH_CONNECTION || '').split(' ');
  const host = parts.length === 4 ? parts[2] : null;
  const p = host && parts[3] !== '22' ? `-p ${parts[3]} ` : '';
  return { cmd: `ssh -N -L ${port}:127.0.0.1:${port} ${p}${user}@${host || '<서버주소>'}`, guessed: !!host };
}

function instructions(v, env = process.env) {
  const { cmd, guessed } = sshLine(v.info.port, { env });
  return [
    `원격 보기: ${v.info.name}  (이 프로필은 void 가 켜 둔 가상 화면에서 실행 중, CDP 꺼짐)`,
    '',
    '1) 메인 PC 의 터미널(PowerShell 등)에서 SSH 터널을 열고 그대로 둡니다:',
    `     ${cmd}`,
    guessed ? '   (서버 주소는 현재 SSH 접속에서 추정했습니다 — 평소 접속하는 호스트/별칭과 다르면 그것으로 바꾸세요.)'
      : '   <서버주소> 는 평소 이 서버에 SSH 접속할 때 쓰는 것과 같은 호스트(또는 ssh 별칭)를 쓰세요.',
    '',
    '2) 메인 PC 의 웹브라우저에서 열기 (링크 전체, #t=… 포함):',
    `     ${v.info.url}`,
    '',
    '• 창을 닫거나 터널이 끊겨도 브라우저는 계속 실행됩니다 — 터널을 다시 열고 같은 링크로 재접속하세요.',
    '• 한 번에 한 화면만 접속됩니다 (새로 접속하면 이전 접속이 끊김).',
    '• 클립보드: 텍스트만, 양방향(원격 복사 → 페이지 텍스트 상자, 상자의 텍스트 → 원격 클립보드). 파일 공유/전송은 없습니다.',
    '• 한글: 메인 PC IME 로 화면에 직접 치면 조합이 깨질 수 있습니다 → 좌하단 [한글/붙여넣기] 상자에 입력 후 [원격에 입력].',
    `• 종료: Ctrl-C 또는 \`void browser stop ${v.info.name}\` (브라우저 종료 → 재암호화 → 가상 화면 삭제).`,
  ].join('\n');
}

// 프로필을 원격 보기로 연다. 이미 우리 프로세스의 view 면 그대로 돌려준다({already:true}).
// 다른 디스플레이에서 실행 중이면 옮길 수 없다 → confirm(메시지) 가 true 일 때만 정상 종료 후 view 로 재시작.
async function open(name, { root, port = 0, size, bin, confirm, deps } = {}) {
  if (!supported()) throw new Error('원격 보기는 Linux/WSL 에서만 지원됩니다.');
  const existing = views.get(name);
  if (existing) return { ...existing, already: true };
  deps = deps || requireDeps();
  if (!store.isUnlocked()) throw new Error('잠겨 있습니다 — 패스프레이즈가 필요합니다.');
  const st = await vb.status(name, { root });
  if (st.running) {
    const where = st.view ? `다른 void 프로세스(pid ${st.supervisor})의 원격 보기로` : st.headless ? 'headless 로' : st.port ? '원격 디버깅(CDP)이 켜진 채' : '이 PC 화면(WSLg)에서';
    const msg = `'${name}' 은(는) 이미 ${where} 실행 중입니다. 실행 중인 브라우저는 다른 화면으로 옮길 수 없습니다.\n정상 종료(재암호화) 후 원격 보기로 다시 시작할까요?`;
    if (!confirm || !(await confirm(msg))) throw new Error(`'${name}' 이(가) 이미 실행 중이라 원격 보기를 시작하지 않았습니다 (void browser stop ${name} 후 다시 시도).`);
    await vb.stop(name, { root });
  }
  sweepOrphans();
  const disp = await startDisplay({ size, deps });
  const relay = createRelay({ sock: disp.sock, token: crypto.randomBytes(32).toString('base64url'), port });
  let closing = null, resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  const onExit = () => { try { killTree(disp.view); } catch {} };
  const close = () => closing || (closing = (async () => { // 멱등 — 중복 호출도 같은 Promise(정리 완료)를 기다린다
    process.removeListener('exit', onExit);
    await relay.close().catch(() => {});
    killTree(disp.view); views.delete(name); resolveDone();
  })());
  try {
    const p = await relay.listen();
    await vb.start(name, { root, bin, env: disp.env, args: ['--ozone-platform=x11', '--window-position=0,0'],
      view: { dir: disp.view.dir, xvnc: disp.view.xvnc, wm: disp.view.wm, display: disp.view.display, port: p, owner: process.pid } });
    process.on('exit', onExit); // vb 의 exit 훅(크롬 정상 종료·재암호화) 뒤에 실행된다
    const v = {
      info: { name, port: p, url: `http://127.0.0.1:${p}/#t=${relay.token}`, display: disp.view.display },
      relay, env: { DISPLAY: disp.env.DISPLAY, XAUTHORITY: disp.env.XAUTHORITY }, done,
      async stop() { await vb.stop(name, { root }); await close(); },
      // 'ok' | 'timeout' | 'cancel' | 'closed'
      waitConnected(ms, signal) {
        if (closing) return Promise.resolve('closed');
        if (relay.connected()) return Promise.resolve('ok');
        return new Promise((resolve) => {
          const fin = (r) => { clearTimeout(t); relay.ev.off('viewer', onV); signal && signal.removeEventListener('abort', onA); resolve(r); };
          const onV = () => fin('ok'), onA = () => fin('cancel'), t = setTimeout(() => fin('timeout'), ms);
          relay.ev.on('viewer', onV); if (signal) { if (signal.aborted) onA(); else signal.addEventListener('abort', onA, { once: true }); }
          done.then(() => fin('closed'));
        });
      },
    };
    views.set(name, v);
    vb.waitStopped(name).then(close); // 크롬 종료(정지/Ctrl-C/창 닫기/크래시) → 릴레이·디스플레이·소켓 dir 정리
    return v;
  } catch (e) { await close(); throw e; }
}

// ── CLI ────────────────────────────────────────────────────────────────────────
async function cli(name, rest, io) {
  if (!supported()) { console.log('void browser view: Linux/WSL 에서만 지원됩니다 (macOS/Windows 미지원).'); return; }
  const flags = rest.filter(a => a.startsWith('--'));
  const pi = rest.indexOf('--port');
  const port = pi >= 0 ? Number(rest[pi + 1]) : 0;
  if (pi >= 0 && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) throw new Error('사용법: --port <1024-65535>');
  const confirm = flags.includes('--restart') ? async () => true : io.askYesNo;
  const v = await open(name, { port, confirm });
  console.log(instructions(v));
  process.on('SIGINT', () => { vb.stopLocal(name); });
  await v.done;
  console.log(`stopped ${name} (재암호화 완료, 가상 화면 삭제됨)`);
}

module.exports = { supported, checkDeps, requireDeps, aptLine, open, cli, instructions, sshLine, createRelay, checkRequest, startDisplay,
  killTree, cleanupOrphan, sweepOrphans, xauthEntry, views, eq, hostName, CSP, alive };
