'use strict';

// void browser — 이름 붙은 브라우저 프로필(암호화 저장 + 영속 쿠키/세션)을 서브프로세스로 띄우고 끈다.
// 한 번 로그인하면 다음 실행에도 로그인이 유지된다. 프로필은 void 가 관리하는 동안에만 평문으로 존재한다.
//
// 레이아웃: storageDir()/browsers/<name>/{profile.vbx(암호화), meta.json, state.json, stop.req}
//   meta.json  = {debug, port, kdf, verifier}  debug=false 가 기본 — 원격 디버깅(CDP)은 프로필별 명시적
//                opt-in (CDP 포트는 인증이 없어 로컬 프로세스 누구나 쿠키를 덤프할 수 있다). 켤 때만 포트 배정.
//   state.json = {supervisor, pid, port, headless, runDir, startedAt}  실행 중일 때만 존재.
// 암호화/복호화/런타임 dir 은 voidBrowserStore.js 가 전담한다.
//
// 감독(supervisor) 모델: 평문이 있는 동안 void 프로세스가 크롬의 부모로 남아 종료를 기다렸다가
// 재암호화 → 평문 삭제까지 책임진다. CLI `void browser start` 는 그래서 포그라운드로 블록되고(Ctrl-C=정상 종료),
// 메뉴에서는 void 프로세스 안에서 감독한다. 다른 터미널의 `void browser stop` 은 stop.req 파일로 감독자에게 요청한다
// (패스프레이즈는 감독자 메모리에만 있다). 감독자가 SIGKILL 등으로 죽으면 다음 void browser 실행 시 recover 가
// 남은 평문을 재암호화(패스프레이즈 입력 시)하거나 삭제한다 — 평문을 그대로 두지 않는다.
//
// WSL 기본값: Linux google-chrome + WSLg(DISPLAY=:0/wayland). Windows chrome.exe 는 쓰지 않는다 —
// WSL 파일시스템(\\wsl$) 프로필에서 락이 깨지고(LockFileEx), NAT 모드에서는 Windows 의 127.0.0.1
// 디버그 포트가 WSL 에서 닿지 않는다. 필요하면 VOID_BROWSER_BIN 으로 직접 지정.

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const store = require('./voidBrowserStore');
const { NAME_RE, rootDir, profDir, readJson, writeJson } = store;

const PORT_BASE = 9300;
const PORT_MAX = 9399;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const sf = (root, name) => path.join(profDir(root, name), 'state.json');
const stopReq = (root, name) => path.join(profDir(root, name), 'stop.req');

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 좀비(자식이 죽었지만 아직 수거 전)는 죽은 것으로 본다 — 동기 대기 루프 중에는 이벤트 루프가 수거하지 못한다.
function procAlive(pid) {
  if (!pidAlive(pid)) return false;
  try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
}
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 명령행에 needle 이 들어 있는 프로세스(자기 자신 제외) — Linux 한정. runDir 을 쓰는 크롬은 --user-data-dir=<runDir> 를 가진다.
function usersOf(needle, { environ = false } = {}) {
  if (process.platform !== 'linux' || !needle) return [];
  const out = [];
  let ls = []; try { ls = fs.readdirSync('/proc').filter(x => /^\d+$/.test(x)); } catch {}
  for (const p of ls) {
    const pid = Number(p); if (pid === process.pid) continue;
    for (const f of environ ? ['cmdline', 'environ'] : ['cmdline']) {
      try { if (fs.readFileSync(`/proc/${pid}/${f}`).includes(needle)) { if (procAlive(pid)) out.push(pid); break; } } catch {}
    }
  }
  return out;
}
// needle 을 쓰는 프로세스를 모두 종료(TERM → 3초 후 KILL). 종료시킨 수를 반환. 동기(exit 훅에서도 쓴다).
function killUsers(needle, opts) {
  const pids = usersOf(needle, opts);
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch {} }
  for (let t = 0; t < 3000 && pids.some(procAlive); t += 50) sleepSync(50);
  for (const pid of pids) if (procAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  for (let t = 0; t < 1000 && pids.some(procAlive); t += 50) sleepSync(50);
  return pids.length;
}

function cdpUp(port, timeout = 800) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout }, res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

// OS 가 고른 빈 포트(127.0.0.1) — 매 실행마다 새로 받는다.
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function portFree(port) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function allocPort(root) {
  const used = new Set(store.listNames(root).map(n => (store.readMeta(root, n) || {}).port));
  for (let p = PORT_BASE; p <= PORT_MAX; p++) if (!used.has(p) && await portFree(p)) return p;
  throw new Error('빈 디버그 포트가 없습니다.');
}

// ── 패스프레이즈 ───────────────────────────────────────────────────────────────
// ask(질문) → 입력 문자열(숨김). 첫 사용이면 새 패스프레이즈를 두 번 받아 확인한다.
async function ensureUnlocked(ask, { root } = {}) {
  if (store.isUnlocked()) return;
  const fresh = store.listNames(root).length === 0;
  const p = await ask(fresh ? '새 마스터 패스프레이즈 (8자 이상, 분실 시 복구 불가): ' : '마스터 패스프레이즈: ');
  if (fresh && (await ask('패스프레이즈 확인: ')) !== p) throw new Error('패스프레이즈가 일치하지 않습니다.');
  store.unlock(root, p);
}

// ── 프로필 ─────────────────────────────────────────────────────────────────────
async function create(name, { root } = {}) {
  if (fs.existsSync(profDir(root, name))) throw new Error(`이미 있는 프로필: ${name}`);
  store.init(root, name, { debug: false, port: null, created_at: new Date().toISOString() });
  return { name, debug: false };
}

// 기존 평문 --user-data-dir 을 암호화 등록하고 평문 원본을 삭제한다.
async function importProfile(name, srcDir, { root, confirm } = {}) {
  if (fs.existsSync(profDir(root, name))) throw new Error(`이미 있는 프로필: ${name}`);
  store.importPlain(root, name, srcDir, { confirm });
  const m = store.readMeta(root, name); store.writeMeta(root, name, { ...m, debug: false, port: null, created_at: new Date().toISOString() });
  return { name, imported: true };
}

// CDP opt-in 토글. 켤 때 고유 포트를 배정(한 번)한다. 소유자(CLI/메뉴)만 켠다 — MCP 에는 노출하지 않는다.
async function setDebug(name, on, { root } = {}) {
  const meta = store.readMeta(root, name);
  if (!meta) throw new Error(`없는 프로필: ${name}`);
  if ((await status(name, { root })).running) throw new Error('실행 중에는 바꿀 수 없습니다. 먼저 stop 하세요.');
  if (on && !meta.port) meta.port = await allocPort(root);
  meta.debug = !!on;
  store.writeMeta(root, name, meta);
  return { name, debug: meta.debug, port: meta.port };
}

// ── 상태 ───────────────────────────────────────────────────────────────────────
const sup = new Map(); // name → {child, runDir, root, finished, done, timer} — 이 프로세스가 감독 중인 프로필

async function status(name, { root } = {}) {
  const meta = store.readMeta(root, name);
  if (!meta) throw new Error(`없는 프로필: ${name}`);
  const base = { name, debug: !!meta.debug };
  const st = readJson(sf(root, name));
  if (st && !(st.runDir && fs.existsSync(st.runDir))) { fs.rmSync(sf(root, name), { force: true }); } // 평문 없음 → 낡은 기록(재부팅 등)
  else if (st && pidAlive(st.supervisor)) {
    const cdp = st.port ? `http://127.0.0.1:${st.port}` : null;
    // CDP 켠 프로필은 시작 유예 이후 포트 응답까지 확인(pid 재사용 방지)
    if (!st.port || await cdpUp(st.port) || Date.now() - Date.parse(st.startedAt) < 15000) {
      return { ...base, running: true, pid: st.pid, supervisor: st.supervisor, port: st.port, headless: !!st.headless, cdp, view: st.view || null };
    }
    return { ...base, running: false, stale: true, port: meta.port };
  } else if (st) return { ...base, running: false, stale: true, port: meta.port }; // 감독자 사망 — recover 필요
  return { ...base, running: false, port: meta.port };
}

async function list({ root } = {}) {
  return Promise.all(store.listNames(root).map(n => status(n, { root })));
}

// ── 크래시 복구 ────────────────────────────────────────────────────────────────
// 감독자가 죽고 남은 평문 dir: 고아 크롬을 정상 종료시킨 뒤, 패스프레이즈가 있으면 재암호화(검증 후 삭제),
// 없으면 삭제(마지막 정상 종료 시점의 아카이브는 그대로 보존됨).
async function recover(name, { root } = {}) {
  const st = readJson(sf(root, name));
  if (!st || sup.has(name) || (pidAlive(st.supervisor) && st.runDir && fs.existsSync(st.runDir))) return null;
  if (st.pid && pidAlive(st.pid)) {
    await softStop(st.pid, st.port);
    for (let t = 0; t < 10000 && pidAlive(st.pid); t += 100) await sleep(100);
    if (pidAlive(st.pid)) killPid(st.pid, true);
  }
  let how = 'wiped';
  if (st.runDir) killUsers(`--user-data-dir=${st.runDir}`); // 감독 없이 남은 다른 인스턴스(shim 이 띄운 것 등)
  if (st.runDir && fs.existsSync(st.runDir)) {
    if (store.isUnlocked()) { store.finalize(root, name, st.runDir); how = 're-encrypted'; }
    else store.wipe(st.runDir);
  }
  if (st.view) require('./voidBrowserView').cleanupOrphan(st.view); // 가상 디스플레이/WM/소켓 dir 정리
  fs.rmSync(sf(root, name), { force: true });
  return how;
}

// 평문 런타임 dir 에 "지킬 만한 세션"이 있는가 (쿠키/로그인/저장소가 비어 있지 않음). 크롬이 막 떴다 죽은 껍데기(Local State 등만)는 false.
function hasData(dir) {
  const nonEmpty = (p) => { try { const s = fs.statSync(p); return s.isDirectory() ? fs.readdirSync(p).length > 0 : s.size > 0; } catch { return false; } };
  return ['Cookies', 'Network/Cookies', 'Login Data', 'Web Data', 'Local Storage', 'Session Storage', 'IndexedDB', 'Sessions']
    .some(f => nonEmpty(path.join(dir, 'Default', f)));
}

// 어떤 state.json 도 가리키지 않고 쓰는 프로세스도 없는 이 사용자의 void-browser-* 런타임 dir.
// 데이터가 없으면 삭제, 있으면 잠금 해제 상태에서 orphan-<ts>.vbx 로 구조한 뒤 삭제, 잠겨 있으면 그대로 두고 알린다.
// 반환 [[dirName, 'wiped-empty'|'rescued:<file>'|'kept-locked'|'kept-no-profile']]. 방금 만들어진 dir(minAge) 은 건드리지 않는다.
function sweepRuntime({ root, base = store.runBase(), minAge = 5000, dryRun = false } = {}) {
  if (process.platform !== 'linux') return []; // usersOf 가 Linux 전용 — 사용 중인지 알 수 없으면 지우지 않는다(state 기반 recover 는 그대로 동작)
  const out = [];
  let ents = []; try { ents = fs.readdirSync(base); } catch { return out; }
  const referenced = new Set([...sup.values()].map(e => e.runDir));
  for (const n of store.listNames(root)) { const st = readJson(sf(root, n)); if (st && st.runDir) referenced.add(st.runDir); }
  const uid = process.getuid ? process.getuid() : null;
  for (const d of ents) {
    const m = /^void-browser-(.+)-[A-Za-z0-9]{6}$/.exec(d); if (!m) continue;
    const dir = path.join(base, d); let s;
    try { s = fs.lstatSync(dir); } catch { continue; }
    if (!s.isDirectory() || (uid !== null && s.uid !== uid) || referenced.has(dir) || Date.now() - s.mtimeMs < minAge) continue;
    if (usersOf(`--user-data-dir=${dir}`).length) continue; // 쓰는 프로세스가 있다 → 다른 void 가 감독 중일 수 있음
    const data = hasData(dir);
    if (dryRun) { out.push([d, data ? 'has-data' : 'wiped-empty']); continue; }
    if (!data) { store.wipe(dir); out.push([d, 'wiped-empty']); continue; }
    const name = m[1];
    if (!store.isUnlocked()) { out.push([d, 'kept-locked']); continue; }
    if (!store.NAME_RE.test(name) || !store.listNames(root).includes(name)) { out.push([d, 'kept-no-profile']); continue; }
    try { const f = store.saveOrphan(root, name, dir); store.wipe(dir); out.push([d, `rescued:${f}`]); }
    catch { out.push([d, 'kept-locked']); }
  }
  return out;
}
const describeSweep = (n, how) => how === 're-encrypted' ? `recovered ${n}: 평문 재암호화`
  : how === 'wiped' ? `recovered ${n}: 평문 삭제`
  : how === 'wiped-empty' ? `orphan ${n}: 주인 없는 런타임 dir 삭제 (저장할 로그인/쿠키 데이터 없음)`
  : how.startsWith('rescued:') ? `orphan ${n}: 세션 데이터가 있어 암호화 보관 후 삭제 → ${how.slice(8)}`
  : how === 'kept-no-profile' ? `orphan ${n}: 로그인 데이터가 있지만 대응하는 프로필이 없어 그대로 둠 (직접 확인 필요)`
  : `orphan ${n}: 로그인 데이터가 있어 삭제하지 않고 남겨 둠 — 패스프레이즈로 잠금 해제한 뒤 다시 실행하면 암호화 보관됩니다`;

async function sweep({ root, ask } = {}) {
  const stale = [];
  for (const n of store.listNames(root)) if ((await status(n, { root })).stale) stale.push(n);
  const maybeData = sweepRuntime({ root, dryRun: true }).some(([, w]) => w === 'has-data');
  if ((stale.length || maybeData) && !store.isUnlocked() && ask) { try { await ensureUnlocked(ask, { root }); } catch (e) { process.stderr.write(`${e.message} — ${stale.length ? '남은 평문은 삭제됩니다.' : '데이터가 있는 런타임 dir 은 그대로 둡니다.'}\n`); } }
  const out = [];
  for (const n of stale) out.push([n, await recover(n, { root })]);
  return out.concat(sweepRuntime({ root }));
}

// ── 바이너리/디스플레이 ────────────────────────────────────────────────────────
function findBinary({ env = process.env, platform = process.platform, root, exists = fs.existsSync, home = os.homedir() } = {}) {
  const cfg = (readJson(path.join(rootDir(root), 'config.json')) || {}).bin;
  for (const b of [env.VOID_BROWSER_BIN, cfg]) if (b) { if (exists(b)) return b; throw new Error(`지정된 브라우저 바이너리가 없습니다: ${b}`); }
  let cands = [];
  if (platform === 'darwin') {
    cands = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  } else if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    cands = roots.map(r => path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  } else {
    cands = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
    try { // Playwright 빌드(최신 리비전 우선)
      const pw = path.join(home, '.cache', 'ms-playwright');
      for (const d of fs.readdirSync(pw).filter(x => /^chromium-\d+$/.test(x)).sort((a, b) => parseInt(b.slice(9)) - parseInt(a.slice(9)))) {
        cands.push(path.join(pw, d, 'chrome-linux', 'chrome'), path.join(pw, d, 'chrome-linux64', 'chrome'));
      }
    } catch {}
  }
  const hit = cands.find(p => exists(p));
  if (!hit) throw new Error('Chrome/Chromium 을 찾을 수 없습니다. VOID_BROWSER_BIN 환경변수 또는 browsers/config.json {"bin": ...} 로 지정하세요.');
  return hit;
}

// 헤디드인데 DISPLAY 가 비어 있고 WSLg 가 있으면 WSLg 소켓을 가리키게 한다.
function displayEnv(env = process.env, exists = fs.existsSync) {
  const out = { ...env };
  if (process.platform === 'linux' && !out.DISPLAY && !out.WAYLAND_DISPLAY && exists('/mnt/wslg/runtime-dir/wayland-0')) {
    out.DISPLAY = ':0'; out.WAYLAND_DISPLAY = 'wayland-0'; out.XDG_RUNTIME_DIR = '/mnt/wslg/runtime-dir';
  }
  return out;
}

// ── 실행/종료 ──────────────────────────────────────────────────────────────────
function killPid(pid, force) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true });
  else try { process.kill(pid, force ? 'SIGKILL' : 'SIGTERM'); } catch {}
}

// Windows: Node 는 .cmd/.bat 를 직접 spawn 하지 못한다(EINVAL/EFTYPE) → 래퍼 스크립트(VOID_BROWSER_BIN, npm shim)면 cmd.exe 경유.
// spawn(...winCmd(exe, args, opts)) / spawnSync(...winCmd(...)) 로 쓴다.
function winCmd(exe, args, opts) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(exe)) return [exe, args, opts];
  const q = (a) => (/[\s"&|<>^%]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  return [q(exe), args.map(q), { ...opts, shell: true }];
}

// Windows: `taskkill`(강제 아님)은 창 없는 headless 크롬을 못 닫는다("can only be terminated forcefully") → 10초 뒤 강제 종료되어
// 쿠키 flush 가 안 될 수 있다. CDP 포트가 있으면 Browser.close 로 정상 종료를 요청한다(에이전트용 headless 는 항상 포트가 있다).
function cdpClose(port) {
  return new Promise(resolve => {
    const done = () => resolve();
    const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 2000 }, res => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => {
        try {
          const ws = new (require('ws'))(JSON.parse(b).webSocketDebuggerUrl);
          const t = setTimeout(() => { ws.terminate(); done(); }, 3000);
          ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })));
          ws.on('close', () => { clearTimeout(t); done(); }); ws.on('error', () => { clearTimeout(t); done(); });
        } catch { done(); }
      });
    });
    req.on('error', done); req.on('timeout', () => { req.destroy(); done(); });
  });
}
function softStop(pid, port) {
  if (process.platform !== 'win32' || !port) { killPid(pid, false); return Promise.resolve(); }
  return cdpClose(port).then(() => { if (pidAlive(pid)) killPid(pid, false); });
}

// 크롬이 끝난 뒤(정상/비정상 모두) 재암호화 → 평문 삭제 → state 삭제. 멱등. 실패 시 평문·state 를 남기고 알린다.
function finish(name) {
  const e = sup.get(name);
  if (!e || e.finished) return;
  e.finished = true; clearInterval(e.timer);
  const needle = `--user-data-dir=${e.runDir}`;
  try {
    // 감독 크롬은 이미 끝났다. 같은 dir 을 쓰는 다른 인스턴스(로그인 CLI 의 BROWSER shim 이 띄운 비감독 크롬 등)가
    // 남아 있으면 아카이브 뒤에 쓰는 데이터가 사라지므로 먼저 종료 → 암호화 → 다시 종료 → 삭제 확인.
    killUsers(needle);
    store.finalize(e.root, name, e.runDir);
    killUsers(needle); store.wipe(e.runDir);
    fs.rmSync(sf(e.root, name), { force: true });
    guardRunDir(e.runDir, needle);
  } catch (err) {
    process.stderr.write(`void browser: '${name}' 재암호화 실패 — 평문이 ${e.runDir} 에 남아 있습니다: ${err.message}\n`);
  }
  sup.delete(name); e.resolve();
}

// 삭제 뒤 dir 이 다시 생기면(늦게 도착한 비감독 크롬 등) 그 프로세스를 종료하고 지운다 — 사용자에게 알린다.
// 즉시 한 번 + 짧은 시간 동안 몇 번 더 확인(타이머는 unref).
function guardRunDir(dir, needle) {
  const check = () => {
    if (!fs.existsSync(dir) && !usersOf(needle).length) return;
    const n = killUsers(needle); store.wipe(dir);
    process.stderr.write(`void browser: 암호화 후 런타임 dir 이 다시 생겨 정리했습니다 (비감독 브라우저 ${n}개 종료 — 그 사이 입력한 내용은 저장되지 않음): ${dir}\n`);
  };
  check();
  for (const ms of [300, 1000, 2500]) setTimeout(check, ms).unref();
}

function stopAllSync() { // 프로세스 종료 시 — 동기 best-effort: 정상 종료 대기(≤8s) 후 강제 종료
  for (const e of sup.values()) { if (!e.finished && e.child.pid) killPid(e.child.pid, false); }
  const buf = new Int32Array(new SharedArrayBuffer(4));
  for (let t = 0; t < 8000 && [...sup.values()].some(e => pidAlive(e.child.pid)); t += 100) Atomics.wait(buf, 0, 0, 100);
  for (const [name, e] of [...sup]) { if (pidAlive(e.child.pid)) killPid(e.child.pid, true); finish(name); }
}
let hooked = false;
function hookExit() {
  if (hooked) return; hooked = true;
  process.on('exit', stopAllSync);
  for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => { stopAllSync(); process.exit(128); });
}

// port: 이번 실행 한정 임시 CDP 포트(영속 meta 와 무관) — void 가 에이전트에 브라우저를 붙일 때 쓴다.
// env/view/args: 원격 보기(voidBrowserView.js) — 가상 디스플레이 env, state.json 에 남길 정리용 기록, 추가 크롬 인자.
async function start(name, { root, headless = false, bin, port: forcePort, env: envOverride, view, args: extraArgs } = {}) {
  const cur = await status(name, { root });
  if (cur.running) return { ...cur, already: true };
  if (cur.stale) await recover(name, { root });
  if (!store.isUnlocked()) throw new Error('잠겨 있습니다 — 패스프레이즈가 필요합니다.');
  const port = forcePort || (cur.debug ? cur.port : null);
  if (port && !(await portFree(port))) throw new Error(`디버그 포트 ${port} 가 이미 사용 중입니다.`);
  const env = envOverride || displayEnv();
  if (!headless && process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    throw new Error('DISPLAY 가 없어 창을 띄울 수 없습니다 (--headless 로 실행하거나 디스플레이를 설정하세요).');
  }
  const exe = bin || findBinary({ root });
  const startedAt = new Date().toISOString();
  const state = { supervisor: process.pid, pid: null, port, headless, runDir: null, startedAt, ...(view ? { view } : {}) };
  writeJson(sf(root, name), state);
  let runDir;
  try { runDir = store.prepare(root, name, (d) => writeJson(sf(root, name), { ...state, runDir: d })); }
  catch (e) { fs.rmSync(sf(root, name), { force: true }); throw e; } // prepare 가 이미 런타임 dir 을 정리함
  const args = [`--user-data-dir=${runDir}`, '--no-first-run', '--no-default-browser-check'];
  if (port) args.push(`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'); // 127.0.0.1 전용, opt-in 일 때만
  if (headless) args.push('--headless=new');
  if (process.getuid && process.getuid() === 0) args.push('--no-sandbox');
  if (extraArgs) args.push(...extraArgs);
  args.push('about:blank');
  const child = spawn(...winCmd(exe, args, { stdio: 'ignore', env }));
  const e = { child, runDir, root, port, finished: false };
  e.done = new Promise(r => { e.resolve = r; });
  sup.set(name, e); hookExit();
  writeJson(sf(root, name), { ...state, pid: child.pid, runDir });
  child.on('exit', () => finish(name));
  child.on('error', () => finish(name));
  e.timer = setInterval(() => { // 다른 터미널의 `void browser stop` 요청 처리
    if (fs.existsSync(stopReq(root, name))) { fs.rmSync(stopReq(root, name), { force: true }); stopLocal(name); }
  }, 500);
  const res = { name, debug: !!port, running: true, pid: child.pid, port, headless, cdp: port ? `http://127.0.0.1:${port}` : null };
  for (let i = 0; i < 60; i++) { // CDP 켠 경우 최대 ~15s 대기, 아니면 ~2s 동안 살아있는지만 확인
    if (e.finished) break;
    if (port ? await cdpUp(port) : i >= 8) return res;
    await sleep(250);
  }
  stopLocal(name); await e.done;
  throw new Error('브라우저가 시작되지 않았습니다.');
}

// 이 프로세스가 감독 중인 프로필이 완전히 끝나(재암호화 포함) 때까지의 Promise.
const waitStopped = (name) => (sup.get(name) || {}).done || Promise.resolve();

// 이 프로세스가 감독 중인 크롬을 정상 종료(쿠키 flush) → 10s 안에 안 죽으면 강제 종료.
function stopLocal(name) {
  const e = sup.get(name);
  if (!e || e.finished) return e && e.done;
  softStop(e.child.pid, e.port);
  setTimeout(() => { if (!e.finished && pidAlive(e.child.pid)) killPid(e.child.pid, true); }, 10000).unref();
  return e.done;
}

async function stop(name, { root } = {}) {
  if (sup.has(name)) { await stopLocal(name); return { name, running: false, was_running: true }; }
  const st = await status(name, { root });
  if (st.stale) { const how = await recover(name, { root }); return { name, running: false, was_running: true, recovered: how }; }
  if (!st.running) return { name, running: false, was_running: false };
  fs.writeFileSync(stopReq(root, name), '1', { mode: 0o600 }); // 다른 프로세스의 감독자에게 요청
  for (let t = 0; t < 40000; t += 200) { await sleep(200); if (!fs.existsSync(sf(root, name))) return { name, running: false, was_running: true }; }
  fs.rmSync(stopReq(root, name), { force: true });
  throw new Error('감독 프로세스가 응답하지 않습니다 (종료/재암호화 진행 중일 수 있음).');
}

// 프로필(쿠키 포함) 삭제 — 호출자가 사용자 확인을 마쳤다는 뜻의 confirm:true 가 필수.
async function remove(name, { root, confirm } = {}) {
  const dir = profDir(root, name);
  if (confirm !== true) throw new Error('프로필 삭제에는 확인(confirm)이 필요합니다.');
  if (!fs.existsSync(dir)) throw new Error(`없는 프로필: ${name}`);
  const s = await status(name, { root });
  if (s.running || s.stale) throw new Error('실행 중인 프로필은 삭제할 수 없습니다. 먼저 stop 하세요.');
  store.removeData(root, name);
  return { name, removed: true };
}

// ── CLI / 메뉴 ─────────────────────────────────────────────────────────────────
const fmt = (s) => `${s.name}\t${s.running ? `running pid=${s.pid}${s.cdp ? ' ' + s.cdp : ''}` : s.stale ? 'stale (평문 복구 필요)' : 'stopped'}${s.debug ? ' [debug on]' : ''}`;

let _lines = null;
function askSecret(q) { // TTY: 입력 숨김. 파이프: stdin 한 줄씩(자동화/테스트용)
  if (!process.stdin.isTTY) { if (!_lines) _lines = fs.readFileSync(0, 'utf8').split('\n'); return Promise.resolve(_lines.shift() || ''); }
  return new Promise(res => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (t) => { if (t.includes(q)) process.stdout.write(t); };
    rl.question(q, a => { rl.close(); process.stdout.write('\n'); res(a); });
  });
}
async function askYesNo(q) {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise(r => rl.question(q, r)); rl.close();
  return /^y(es)?$/i.test(a.trim());
}

const HELP = `void browser — 로그인이 유지되는 이름 붙은 브라우저 프로필 (암호화 저장)

사용법: void browser [명령] [이름]

  list                    프로필 목록과 실행 상태 (인자 없이 \`void browser\` 만 써도 동일)
  new <이름>              새 프로필 만들기
  import <이름> <dir>     기존 user-data-dir 을 암호화해 등록하고 평문 원본 삭제
  start <이름> [--headless]  브라우저 실행 (창 없이 띄우려면 --headless)
  view <이름> [--port N] [--restart]  다른 PC 의 웹브라우저에서 이 프로필의 전체 크롬 창을 사용 (SSH 터널, Linux/WSL 전용)
  stop <이름>             브라우저 종료 + 재암호화 (다른 터미널에서도 가능)
  debug <이름> on|off     원격 디버깅(CDP) 포트 켜기/끄기 (기본 off)
  rm <이름> [--yes]       프로필과 로그인 정보 영구 삭제 (--yes: 확인 생략)
  help, --help, -h        이 도움말

예시:
  void browser new work              프로필 만들기 (처음이면 마스터 패스프레이즈 설정)
  void browser start work            실행 → 로그인 → 창을 닫거나 Ctrl-C 로 종료
  void browser import old ~/.config/chrome-old   기존 프로필 가져오기
  void browser stop work             (다른 터미널에서) 종료

참고:
  • 마스터 패스프레이즈 1개가 모든 프로필에 쓰입니다. void 프로세스당 한 번만 입력하며 디스크에 저장되지 않습니다.
  • start 는 브라우저가 닫힐 때까지 터미널을 점유합니다. 여러 개를 동시에 띄우려면
    메뉴 설정 및 이력 → 브라우저 프로필 에서 실행하세요 (void 가 여러 프로필을 함께 관리).`;
const SUBS = new Set(['list', 'ls', 'new', 'create', 'import', 'start', 'view', 'stop', 'debug', 'rm', 'remove']);

async function cli(rest, io = { askSecret, askYesNo }) {
  const [sub = 'list', name, arg3] = rest;
  if (!SUBS.has(sub)) { console.log(HELP); return; } // help/--help/-h 및 알 수 없는 명령
  const flags = rest.filter(a => a.startsWith('--'));
  const need = () => { if (!name || name.startsWith('--')) throw new Error(`사용법: void browser ${sub} <name>`); };
  if (sub !== 'stop') for (const [n, how] of await sweep({ ask: io.askSecret })) console.log(describeSweep(n, how));
  switch (sub) {
    case 'list': case 'ls': (await list()).forEach(s => console.log(fmt(s))); return;
    case 'new': case 'create': need(); await ensureUnlocked(io.askSecret); { const r = await create(name); console.log(`created ${r.name} (암호화 저장, 원격 디버깅 off)`); } return;
    case 'import': need();
      if (!arg3 || arg3.startsWith('--')) throw new Error('사용법: void browser import <name> <기존 user-data-dir>');
      if (!flags.includes('--yes') && !(await io.askYesNo(`'${arg3}' 를 암호화해 '${name}' 로 등록하고 평문 원본을 삭제합니다. 계속? [y/N] `))) { console.log('취소'); return; }
      await ensureUnlocked(io.askSecret); await importProfile(name, path.resolve(arg3), { confirm: true }); console.log(`imported ${name} (평문 원본 삭제됨)`); return;
    case 'start': need(); await ensureUnlocked(io.askSecret); {
      const r = await start(name, { headless: flags.includes('--headless') });
      console.log(`${r.already ? 'already running' : 'started'} ${fmt(r)}`);
      if (r.already) return;
      console.log('Ctrl-C 또는 `void browser stop ' + name + '` 로 종료하면 재암호화 후 평문을 삭제합니다.');
      process.on('SIGINT', () => stopLocal(name));
      await sup.get(name)?.done; console.log(`stopped ${name} (재암호화 완료)`); } return;
    case 'view': need(); await ensureUnlocked(io.askSecret); await require('./voidBrowserView').cli(name, rest, io); return;
    case 'stop': need(); { const r = await stop(name); console.log(r.was_running ? `stopped ${name}${r.recovered ? ` (recovered: ${r.recovered})` : ''}` : `${name} is not running`); } return;
    case 'debug': need(); { if (arg3 !== 'on' && arg3 !== 'off') throw new Error('사용법: void browser debug <name> on|off'); const r = await setDebug(name, arg3 === 'on');
      console.log(r.debug ? `debug ON ${name} → http://127.0.0.1:${r.port} (인증 없는 CDP: 로컬 프로세스가 실행 중 쿠키를 읽을 수 있음)` : `debug off ${name}`); } return;
    case 'rm': case 'remove': need();
      if (!flags.includes('--yes') && !(await io.askYesNo(`프로필 '${name}' 와 저장된 로그인 정보를 영구 삭제합니다. 계속? [y/N] `))) { console.log('취소'); return; }
      await remove(name, { confirm: true }); console.log(`removed ${name}`); return;
  }
}

// 대화형 메뉴 — launcher.js 의 설정 메뉴에서 호출된다. void 프로세스가 감독자이므로 메뉴를 나가도 브라우저는
// void 가 살아 있는 동안 유지되고, void 종료 시 정상 종료 + 재암호화된다.
async function browserMenu(ui, c) {
  const ask = (q) => ui.input(q.replace(/:\s*$/, ''), true);
  try { await sweep({ ask }); await ensureUnlocked(ask); } catch (e) { await ui.message(c.warn + e.message + c.RESET); return; }
  while (true) {
    const profs = await list();
    const items = profs.map((s, i) => ({ key: String(i + 1), label: s.name, desc: (s.running ? '● 실행 중' : '중지됨') + (s.cdp ? ` ${s.cdp}` : '') }));
    items.push({ key: 'n', label: '새 프로필 만들기' });
    const sel = await ui.menu('브라우저 프로필 (암호화 저장)', items, { back: true });
    if (!sel) return;
    try {
      if (sel.key === 'n') {
        const nm = (await ui.input('프로필 이름 (영문/숫자/-/_)') || '').trim();
        if (nm) { await create(nm); await start(nm); }
        continue;
      }
      const s = profs[Number(sel.key) - 1];
      const act = await ui.menu(s.name, [
        { key: '1', label: s.running ? '종료' : '실행' },
        { key: '3', label: '원격 보기로 실행', desc: '다른 PC 웹브라우저에서 사용 (SSH 터널, Linux/WSL)' },
        { key: '2', label: '삭제', desc: '쿠키/로그인 정보 포함 영구 삭제' },
      ], { back: true });
      if (!act) continue;
      if (act.key === '1') await (s.running ? stop(s.name) : start(s.name));
      else if (act.key === '3') {
        const view = require('./voidBrowserView');
        if (!view.supported()) { await ui.message('원격 보기는 Linux/WSL 에서만 지원됩니다.'); continue; }
        const confirm = async (q) => { const r = await ui.menu(q, [{ key: '1', label: '예, 재시작' }, { key: '2', label: '아니오' }], { back: true }); return !!r && r.key === '1'; };
        const v = await view.open(s.name, { confirm });
        await ui.message(view.instructions(v));
      } else {
        const yn = await ui.menu(`'${s.name}' 영구 삭제?`, [{ key: '1', label: '예, 삭제' }, { key: '2', label: '아니오' }], { back: true });
        if (yn && yn.key === '1') await remove(s.name, { confirm: true });
      }
    } catch (e) { await ui.message(c.warn + e.message + c.RESET); }
  }
}

module.exports = { create, importProfile, setDebug, status, list, recover, sweep, ensureUnlocked, start, stop, remove,
  findBinary, displayEnv, pidAlive, procAlive, killPid, winCmd, usersOf, killUsers, sweepRuntime, describeSweep, hasData, freePort, waitStopped, stopLocal, portFree, cli, HELP, askYesNo, askSecret, browserMenu, NAME_RE };
