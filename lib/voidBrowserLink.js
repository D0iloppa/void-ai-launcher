'use strict';

// void browser ↔ LLM CLI 세션 연결 — (1) 세션↔브라우저 프로필 매핑 (2) 매핑된 브라우저로 인증 갱신
// (3) 에이전트 실행 시 브라우저 붙이기. 브라우저 쪽 감독/암호화/종료는 전부 voidBrowser.js 를 재사용한다.
// 이 파일은 설정 메뉴/--browser 경로에서만 require 된다(일반 실행 경로는 로드하지 않음).
//
// 인증 갱신 원칙: 브라우저에서 쿠키/토큰을 꺼내지 않는다. CLI 의 공식 OAuth 로그인을 임시 config dir 에서 돌리고
// (BROWSER shim 이 URL 을 이미 떠 있는 Chrome 의 같은 --user-data-dir 로 넘김), 검증이 끝난 뒤에야 자격증명 파일 1개를
// rename 으로 교체한다. 실패하면 원본은 건드리지 않은 채 남는다.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const vb = require('./voidBrowser');
const store = require('./voidBrowserStore');

// ── Part 1: 매핑 ───────────────────────────────────────────────────────────────
// session.browser = 프로필 이름(선택 필드). 프로필이 사라졌으면 missing 으로 보고 미매핑으로 취급한다.
function mapping(session, root) {
  const name = session && session.browser;
  if (!name) return { name: null, missing: false };
  const ok = store.NAME_RE.test(name) && store.listNames(root).includes(name);
  return { name: ok ? name : null, missing: !ok, raw: name };
}
const mappingLabel = (m) => m.missing ? `${m.raw} (프로필 없음)` : (m.name || '');

function setMapping(session, name, saveSession) {
  if (name) session.browser = name; else delete session.browser;
  saveSession(session);
}

// ── I/O 도우미 ─────────────────────────────────────────────────────────────────
function menuIo(ui) {
  return {
    ask: (q) => ui.input(q.replace(/:\s*$/, ''), true),
    yesNo: async (q) => { const r = await ui.menu(q, [{ key: '1', label: '예' }, { key: '2', label: '아니오' }], { back: true }); return !!r && r.key === '1'; },
    say: (m) => ui.message(m),
  };
}
const cliIo = () => ({ ask: vb.askSecret, yesNo: vb.askYesNo, say: async (m) => { process.stderr.write(m + '\n'); } });

// ── Part 2: 인증 갱신 ──────────────────────────────────────────────────────────
// 로그인 명령이 있고 세션별 config dir 로 격리 가능한 CLI 만. agy 는 로그인 서브커맨드도, 세션별 홈 env 도 없다.
const CLIS = {
  claude: { env: 'CLAUDE_CONFIG_DIR', cred: '.credentials.json', login: ['auth', 'login'], status: ['auth', 'status', '--json'] },
  codex:  { env: 'CODEX_HOME',        cred: 'auth.json',         login: ['login'],          status: ['login', 'status'] },
};
const NO_AUTH = { agy: 'agy 는 세션별 인증을 분리할 수 없음 (공용 ~/.gemini 사용, 건드리지 않음)' };

const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// 자격증명 파일이 형식상 유효한가 (내용은 출력하지 않는다).
function credValid(kind, file) {
  const j = readJ(file);
  if (!j) return false;
  if (kind === 'claude') return !!(j.claudeAiOauth && typeof j.claudeAiOauth.accessToken === 'string' && j.claudeAiOauth.accessToken);
  return !!((j.tokens && j.tokens.access_token) || j.OPENAI_API_KEY);
}

// CLI 의 status 명령 + 비밀이 아닌 메타데이터에서 {loggedIn, id} — 읽지 못하면 id=null.
function readAccount(kind, cmd, dir) {
  const def = CLIS[kind];
  const r = spawnSync(...vb.winCmd(cmd, def.status, { env: { ...process.env, [def.env]: dir }, encoding: 'utf8', timeout: 30000 }));
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (kind === 'claude') {
    const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
    if (!j) return { loggedIn: false, id: null };
    return { loggedIn: j.loggedIn === true, id: [j.email, j.orgId].filter(Boolean).join('|') || null };
  }
  const meta = readJ(path.join(dir, def.cred));
  return { loggedIn: r.status === 0 && /logged in/i.test(out) && !/not logged in/i.test(out), id: (meta && meta.tokens && meta.tokens.account_id) || null };
}

// 같은 세션 dir 을 쓰는 다른 프로세스가 있는지 (Linux /proc 한정, best-effort).
function sessionInUse(dirPath, envKey) {
  try {
    const needle = Buffer.from(`${envKey}=${dirPath}\0`);
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      try { if (fs.readFileSync(`/proc/${pid}/environ`).includes(needle)) return true; } catch {}
    }
  } catch {}
  return false;
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Esc/Ctrl-C 로 취소할 수 있는 AbortSignal (TTY 가 아니면 취소 없음). release() 로 원복.
function cancelWatcher() {
  const ac = new AbortController();
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') return { signal: ac.signal, release() {} };
  const wasRaw = stdin.isRaw;
  const onData = (b) => { const s = b.toString(); if (s === '\x1b' || s === '\x03') ac.abort(); };
  try { stdin.setRawMode(true); } catch {}
  stdin.resume(); stdin.on('data', onData);
  return { signal: ac.signal, release() { stdin.off('data', onData); try { stdin.setRawMode(!!wasRaw); } catch {} } };
}

// 로그인 명령을 돌리고 {code, why} — why: exit|timeout|cancel|browser-closed. 출력은 버린다(URL 이 찍히므로).
function runLogin(cmd, args, env, { signal, timeoutMs, alive, pollMs = 2000 }) {
  return new Promise((resolve) => {
    // 자기 프로세스 그룹으로 띄운다 — 종료 시 CLI 와 그 자식(BROWSER shim, shim 이 띄운 크롬 핸드오프)을 그룹째 정리해
    // 브라우저 teardown 뒤에 늦게 shim 이 돌아 새 크롬을 띄우는 일이 없게 한다. Windows 는 그룹이 없어 트리째 taskkill.
    const win = process.platform === 'win32';
    const child = spawn(...vb.winCmd(cmd, args, { env, stdio: 'ignore', detached: !win }));
    const killGroup = (sig) => { try { if (!win) process.kill(-child.pid, sig); else if (child.exitCode === null) vb.killPid(child.pid, true); } catch {} };
    let why = 'exit';
    const kill = (w) => { if (why === 'exit') why = w; killGroup('SIGTERM'); setTimeout(() => killGroup('SIGKILL'), 3000).unref(); };
    const t = setTimeout(() => kill('timeout'), timeoutMs);
    const poll = setInterval(async () => { if (!(await alive())) kill('browser-closed'); }, pollMs);
    const onAbort = () => kill('cancel');
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const end = (code) => {
      clearTimeout(t); clearInterval(poll); if (signal) signal.removeEventListener('abort', onAbort);
      killGroup('SIGTERM'); setTimeout(() => killGroup('SIGKILL'), 1000).unref(); // 남은 자식(들)
      resolve({ code, why });
    };
    child.on('exit', end);
    child.on('error', () => end(-1));
  });
}

// 같은 조건의 Windows(.cmd) 판. 인자의 URL 은 %* 로 전달.
function shimCmd({ armed, runDir, pid, exe }) {
  return ['@echo off', `if not exist "${armed}" exit /b 1`, `if not exist "${runDir}" exit /b 1`,
    `tasklist /fi "PID eq ${Number(pid)}" /nh 2>nul | find "${Number(pid)}" >nul || exit /b 1`,
    `"${exe}" --user-data-dir="${runDir}" %* >nul 2>&1`, ''].join('\r\n');
}
// BROWSER shim 본문. 조건이 하나라도 깨지면 아무것도 실행하지 않고 실패(exit 1)한다.
function shimScript({ armed, runDir, pid, exe }) {
  return `#!/bin/sh
[ -e ${shq(armed)} ] || exit 1
[ -d ${shq(runDir)} ] || exit 1
kill -0 ${Number(pid)} 2>/dev/null || exit 1
if [ -r /proc/${Number(pid)}/cmdline ]; then grep -qaF -- ${shq('--user-data-dir=' + runDir)} /proc/${Number(pid)}/cmdline || exit 1; fi
exec ${shq(exe)} --user-data-dir=${shq(runDir)} "$@" >/dev/null 2>&1
`;
}

const NOCHANGE = (why) => ({ ok: false, line: `변경 없음 (${why})` });

// opts: {root, io, bins:{claude,codex}, timeoutMs, pollMs, signal, inUse, bin(브라우저 바이너리),
//        where:'local'(기본, 이 PC 화면/WSLg)|'remote'(원격 보기: 가상 디스플레이+noVNC), connectTimeoutMs(원격 접속 대기, 기본 5분), view(테스트용 주입)}
async function renewAuth(session, opts = {}) {
  const { root, io = cliIo() } = opts;
  const kind = (session.toolCommand || 'claude').toLowerCase();
  if (NO_AUTH[kind]) return NOCHANGE(NO_AUTH[kind]);
  const def = CLIS[kind];
  if (!def) return NOCHANGE(`${kind} 는 로그인 명령이 없음`);
  if (session.orca && session.orca.shared) return NOCHANGE('Orca 와 공유 중인 프로필 — Orca 에서 로그인을 갱신하세요');
  const m = mapping(session, root);
  if (!m.name) return NOCHANGE(m.missing ? `매핑된 브라우저 프로필 '${m.raw}' 가 없음` : '매핑된 브라우저 없음');
  const cmd = (opts.bins && opts.bins[kind]) || kind;
  const dir = session.configDir;
  if (!dir || !fs.existsSync(dir)) return NOCHANGE('세션 디렉터리 없음');

  if ((opts.inUse || sessionInUse)(dir, def.env) && !(await io.yesNo('이 세션이 다른 프로세스에서 실행 중입니다. 그래도 갱신할까요?'))) return NOCHANGE('세션이 실행 중이라 취소');

  let startedByUs = false;
  let tmpDir = null;
  let remote = null; // 원격 보기 세션 (opts.where === 'remote')
  try {
    try { await vb.ensureUnlocked(io.ask, { root }); } catch (e) { return NOCHANGE(`브라우저 잠금 해제 실패: ${e.message}`); }
    let st = await vb.status(m.name, { root });
    if (opts.where === 'remote') { // 같은 가상 디스플레이/페이지를 쓰고, 갱신이 끝나면 전부 정리한다. 이미 떠 있는 우리 view 세션은 그대로 둔다.
      try {
        remote = await (opts.view || require('./voidBrowserView')).open(m.name, { root, bin: opts.bin, port: opts.viewPort, confirm: io.yesNo });
        startedByUs = !remote.already;
      } catch (e) { return NOCHANGE(`원격 보기 시작 불가: ${e.message}`); }
      st = await vb.status(m.name, { root });
    } else {
      if (st.running && st.headless) return NOCHANGE('브라우저가 headless 로 실행 중이라 창이 없음 — 종료 후 다시 시도');
      if (!st.running) {
        try { await vb.start(m.name, { root, headless: false, bin: opts.bin }); startedByUs = true; }
        catch (e) { return NOCHANGE(`브라우저 시작 불가: ${e.message}`); }
        st = await vb.status(m.name, { root });
      }
    }
    const runDir = (store.readJson(path.join(store.profDir(root, m.name), 'state.json')) || {}).runDir;
    if (!runDir) return NOCHANGE('브라우저 실행 정보를 읽을 수 없음');
    let exe; try { exe = opts.bin || vb.findBinary({ root }); } catch (e) { return NOCHANGE(e.message); }

    const before = readAccount(kind, cmd, dir);
    tmpDir = fs.mkdtempSync(path.join(path.dirname(dir), '.void-auth-')); // 같은 파일시스템 → rename 이 원자적, codex 는 /tmp 밖 필요
    fs.chmodSync(tmpDir, 0o700);
    // shim 은 "살아 있는 감독 크롬에 URL 을 넘기기"만 한다 — 새 브라우저를 시작하지 않는다:
    // (1) armed 파일(갱신이 끝나면 먼저 지워 무효화) (2) 런타임 dir 존재 (3) 감독 크롬 pid 가 살아 있고 그 dir 을 쓰는 중일 때만 exec.
    // BROWSER 는 Windows claude.exe 도 따른다(.cmd 를 호출함 — 실측).
    const win = process.platform === 'win32';
    const shim = path.join(tmpDir, win ? 'open-url.cmd' : 'open-url.sh');
    const armed = path.join(tmpDir, 'armed'); fs.writeFileSync(armed, '1', { mode: 0o600 });
    const sup = (store.readJson(path.join(store.profDir(root, m.name), 'state.json')) || {}).pid || 0;
    fs.writeFileSync(shim, (win ? shimCmd : shimScript)({ armed, runDir, pid: sup, exe }), { mode: 0o700 });
    const cfg = path.join(tmpDir, 'cfg'); fs.mkdirSync(cfg, { mode: 0o700 });

    const cw = opts.signal ? { signal: opts.signal, release() {} } : cancelWatcher();
    let res;
    try {
      if (remote) { // 뷰어가 붙은 뒤에야 로그인 명령(과 3분 제한)을 시작한다. 접속 대기는 별도 한도.
        await io.say((opts.view || require('./voidBrowserView')).instructions(remote));
        const w = await remote.waitConnected(opts.connectTimeoutMs || 300000, cw.signal);
        if (w !== 'ok') return NOCHANGE({ timeout: '원격 보기 접속 시간 초과', cancel: '취소됨', closed: '브라우저가 종료됨' }[w]);
      }
      await io.say(`브라우저 '${m.name}' 에서 로그인을 완료하세요 (동의/계정 선택은 직접 클릭). 취소: Esc/Ctrl-C, 제한 3분`);
      res = await runLogin(cmd, def.login, { ...process.env, ...(remote ? remote.env : {}), [def.env]: cfg, BROWSER: shim }, {
        signal: cw.signal, timeoutMs: opts.timeoutMs || 180000, pollMs: opts.pollMs,
        alive: async () => (await vb.status(m.name, { root })).running,
      });
    } finally { cw.release(); }
    if (res.why !== 'exit') return NOCHANGE({ timeout: '시간 초과', cancel: '취소됨', 'browser-closed': '브라우저 창이 닫힘' }[res.why]);
    if (res.code !== 0) return NOCHANGE(`로그인 명령 실패 (exit ${res.code})`);

    const fresh = path.join(cfg, def.cred);
    if (!credValid(kind, fresh)) return NOCHANGE('새 자격증명이 만들어지지 않았거나 형식이 올바르지 않음');
    const after = readAccount(kind, cmd, cfg);
    if (!after.loggedIn) return NOCHANGE('로그인 후 status 확인 실패');
    if (before.loggedIn && before.id && after.id && before.id !== after.id
        && !(await io.yesNo('로그인된 계정이 기존과 다릅니다. 이 세션의 계정을 바꿀까요?'))) return NOCHANGE('계정이 달라 기존 자격증명 유지');

    // 교체: 기존본 백업(0600) → rename → 교체본 재검증, 실패하면 복원.
    const real = path.join(dir, def.cred), bak = `${real}.void-bak`;
    const had = fs.existsSync(real);
    if (had) fs.copyFileSync(real, bak, fs.constants.COPYFILE_FICLONE), fs.chmodSync(bak, 0o600);
    try {
      fs.chmodSync(fresh, 0o600); fs.renameSync(fresh, real);
      if (!readAccount(kind, cmd, dir).loggedIn) throw new Error('verify');
    } catch {
      if (had) fs.renameSync(bak, real); else fs.rmSync(real, { force: true });
      return NOCHANGE('교체 후 검증 실패 — 원래 자격증명 복원됨');
    }
    fs.rmSync(bak, { force: true });
    return { ok: true, line: '갱신됨' };
  } catch (e) {
    return NOCHANGE(e.message);
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (startedByUs) { try { await (remote ? remote.stop() : vb.stop(m.name, { root })); } catch {} } // 우리가 띄운 것만 종료+재암호화(+가상 화면 정리)
  }
}

// ── Part 3: 에이전트에 브라우저 붙이기 ──────────────────────────────────────────
// chrome-devtools-mcp 는 이미 떠 있는 브라우저에는 --browserUrl/--wsEndpoint 로만 붙고, pipe 는 MCP 가 직접
// 크롬을 띄울 때만 쓸 수 있다(그러면 void 의 감독/재암호화 경로를 벗어남) → 이번 실행 한정 임시 포트를 쓴다.
const MCP_NAME = 'browser';
// Windows 네이티브: npx 는 npx.cmd 라 MCP 클라이언트가 직접 spawn 할 수 없다 → cmd /c 경유(Claude Code 문서의 Windows 권장 형태).
const mcpCmd = () => process.env.VOID_BROWSER_MCP_CMD ? JSON.parse(process.env.VOID_BROWSER_MCP_CMD)
  : [...(process.platform === 'win32' ? ['cmd', '/c'] : []), 'npx', '-y', 'chrome-devtools-mcp@latest'];

// 반환: {args, cleanup} | {skip:true}(브라우저 없이 계속) | {abort:true}
async function attach(name, toolCommand, opts = {}) {
  const { root, io = cliIo() } = opts;
  const kind = (toolCommand || '').toLowerCase();
  const without = async (why) => (await io.yesNo(`${why} 브라우저 없이 실행할까요?`)) ? { skip: true } : { abort: true };
  if (kind !== 'claude' && kind !== 'codex') return without(`${kind} 는 실행 시 MCP 주입을 지원하지 않습니다 (미지원).`);
  if (!store.NAME_RE.test(name || '') || !store.listNames(root).includes(name)) return without(`브라우저 프로필 '${name}' 가 없습니다.`);

  let startedByUs = false, url;
  try {
    await vb.ensureUnlocked(io.ask, { root });
    const st = await vb.status(name, { root });
    if (st.running) {
      if (!st.cdp) return without(`'${name}' 은(는) 이미 실행 중이지만 원격 디버깅이 꺼져 있어 붙일 수 없습니다.`);
      url = st.cdp; // 이미 소유자가 CDP 를 켜 둔 실행 — 붙이기만 하고 종료하지 않는다
      await io.say(`'${name}' 은(는) 이미 실행 중 — 그대로 붙이고, 에이전트 종료 후에도 끄지 않습니다.`);
    } else {
      const port = await vb.freePort();
      await vb.start(name, { root, headless: true, port, bin: opts.bin });
      startedByUs = true; url = `http://127.0.0.1:${port}`;
    }
  } catch (e) { return without(`브라우저를 시작할 수 없습니다 (${e.message}).`); }

  const mcp = [...mcpCmd(), '--browserUrl', url];
  let tmp = null, args;
  const cleanupSync = () => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); tmp = null; };
  if (kind === 'claude') {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'void-br-')); // 0700
    const f = path.join(tmp, 'mcp.json');
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { [MCP_NAME]: { command: mcp[0], args: mcp.slice(1) } } }), { mode: 0o600 });
    args = ['--mcp-config', f];
  } else {
    args = ['-c', `mcp_servers.${MCP_NAME}.command=${JSON.stringify(mcp[0])}`, '-c', `mcp_servers.${MCP_NAME}.args=${JSON.stringify(mcp.slice(1))}`];
  }
  process.once('exit', cleanupSync);
  await io.say(`⚠ 이 에이전트는 프로필 '${name}' 의 로그인(쿠키·세션)에 접근할 수 있습니다.`);
  let done = false;
  return { args, async cleanup() {
    if (done) return; done = true;
    process.removeListener('exit', cleanupSync); cleanupSync();
    if (startedByUs) { try { await vb.stop(name, { root }); } catch (e) { process.stderr.write(`void browser: '${name}' 종료 실패: ${e.message}\n`); } }
  } };
}

// 메뉴용 opt-in: 항상 "연결 안 함"이 기본(첫 항목). 매핑된 프로필은 표시만 한다. 프로필이 없으면 묻지 않는다.
async function pickLaunchBrowser(ui, session, root) {
  let names; try { names = store.listNames(root); } catch { return null; }
  if (!names.length) return null;
  const mapped = mapping(session, root).name;
  const items = [{ key: '0', label: '연결 안 함 (기본)' }, ...names.map((n, i) => ({ key: String(i + 1), label: n, desc: n === mapped ? '이 세션에 매핑됨' : '' }))];
  const sel = await ui.menu('브라우저 연결 (에이전트가 이 프로필의 로그인을 사용)', items, { back: true });
  return sel && sel.key !== '0' ? sel.label : null;
}

module.exports = { runLogin, shimScript, shimCmd, mapping, mappingLabel, setMapping, renewAuth, attach, pickLaunchBrowser, menuIo, cliIo, sessionInUse, readAccount, credValid, CLIS, NO_AUTH };
