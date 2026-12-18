'use strict';

// void 재기동(컨트롤 패널 R) — "void 프로세스 자체를 새 코드로 다시 띄우되 같은 프로필·같은 대화로".
// 이 파일은 bootstrap.js(재기동되지 않는 안정된 부모)도 require 하므로 fs/path/crypto 만 쓴다(무거운 모듈 금지).
//
// 흐름: bootstrap 이 자식(launcher.js)을 spawn 하면서 프로세스마다 고유한 재기동 파일 경로를 env 로 넘긴다.
// 자식은 R 에서 {tool, profile, sessionId, args, cwd} 를 거기에 쓰고 RESTART_CODE 로 종료 → 부모가 읽고 지운 뒤
// 같은 터미널에서 새 자식을 띄운다. 프로세스 트리마다 파일이 따로라 동시 재기동끼리 섞이지 않는다.
// "a"(전체): 데몬이 레지스트리의 재기동 가능 claude 세션들에 SIGUSR2 를 보내고, 각 세션이 위의 R 흐름을 자기 힘으로 한다.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RESTART_CODE = 75;                       // EX_TEMPFAIL — 일반 종료코드와 겹치지 않는 전용 값
const ENV_FILE = 'VOID_RESTART_FILE';          // 자식이 쓸 재기동 파일 경로
const ENV_PARENT = 'VOID_RESTART_PARENT';      // 그 파일을 읽을 부모 pid (중첩 실행이 남의 파일에 쓰지 않게)
const REBOOT_SIGNAL = 'SIGUSR2';

const dirOf = (base) => path.join(base, 'restart');
const reqDir = (base) => path.join(base, 'reboot-requests');

// 부모(bootstrap) 쪽: 새 파일 경로. 실패하면 null(재기동 없이 실행 — fail-open).
function newRestartFile(base, pid = process.pid) {
  try {
    const d = dirOf(base);
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return path.join(d, `restart-${pid}-${crypto.randomBytes(6).toString('hex')}.json`);
  } catch { return null; }
}

// 자식 쪽: 이 프로세스가 재기동 가능한가(부모가 준 파일이 있고 부모가 실제 내 부모일 때).
function rebootable(env = process.env, ppid = process.ppid) {
  return !!(env[ENV_FILE] && String(env[ENV_PARENT]) === String(ppid));
}

function writeRestartFile(file, spec) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(spec), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// 읽고 반드시 지운다. 없거나 깨졌으면 null.
function readRestartFile(file) {
  let spec = null;
  try { spec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  try { fs.unlinkSync(file); } catch {}
  return spec && typeof spec.tool === 'string' && Array.isArray(spec.args) ? spec : null;
}

// 저장된 명령 → `void` argv. sessionId 가 있으면 --resume, 없으면 그 프로필에서 새 세션.
function restartArgv(spec) {
  return [spec.tool, '--profile', spec.profile, ...(spec.login ? ['--login', spec.login] : []), ...(spec.sessionId ? ['--resume', spec.sessionId] : []), ...spec.args];
}

// ── 직행 CLI 인자: --profile <이름>·--login <프로필>(이 실행에만 쓰는 로그인, soft override) 은 void 플래그(뺀다), --resume 등 나머지는 claude 로 통과 ──
// 반환 { profile, login, rest, error }. 값이 없거나 다른 플래그면 error. --login 은 --profile 과 함께일 때만 뜻이 있다(호출자가 확인).
function parseProfileArg(args) {
  const out = [];
  const got = { profile: null, login: null };
  let error = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = /^--(profile|login)(=(.*))?$/.exec(a);
    if (!m) { out.push(a); continue; }
    const v = m[2] ? m[3] : args[i + 1];
    if (!v || v.startsWith('-')) { error = true; continue; }
    got[m[1]] = v;
    if (!m[2]) i++;
  }
  return { ...got, rest: out, error };
}

// ── "a": 데몬 중계 ───────────────────────────────────────────
// 요청자가 요청 파일을 쓰면 데몬이 처리하고 결과 파일을 남긴다. 데몬은 명령을 저장하지 않고 신호만 보낸다.
function writeRequest(base) {
  const id = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.mkdirSync(reqDir(base), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(reqDir(base), id + '.req'), '{}', { mode: 0o600 });
  return id;
}
function readResult(base, id) {
  const f = path.join(reqDir(base), id + '.res');
  try { const r = JSON.parse(fs.readFileSync(f, 'utf8')); try { fs.unlinkSync(f); } catch {} return r; } catch { return null; }
}

// 데몬 쪽 한 번 처리: 대기 중인 요청마다 재기동 가능 claude 세션에 신호, 나머지는 skipped 로 결과에 적는다.
// peers: registry.listPeers({includeSelf:true}) — 항목은 {pid, tool, session, reboot}. kill/now 는 테스트용 주입.
function processRequests(base, peers, kill = process.kill) {
  let files = [];
  try { files = fs.readdirSync(reqDir(base)).filter(f => f.endsWith('.req')); } catch { return 0; }
  for (const f of files) {
    const signaled = [], skipped = [];
    for (const p of peers) {
      if (!p.tool) continue; // 메뉴에 있는 void 등 — 도구 세션이 아니다
      const label = `${p.tool}${p.session ? `[${p.session}]` : ''}`;
      if (p.reboot && p.tool === 'claude') {
        try { kill(p.pid, REBOOT_SIGNAL); signaled.push(label); } catch { skipped.push(label); }
      } else skipped.push(label);
    }
    const id = f.slice(0, -4);
    try { fs.writeFileSync(path.join(reqDir(base), id + '.res'), JSON.stringify({ signaled, skipped }), { mode: 0o600 }); } catch {}
    try { fs.unlinkSync(path.join(reqDir(base), f)); } catch {}
  }
  // 아무도 안 읽어간 오래된 결과 정리
  try { for (const f of fs.readdirSync(reqDir(base))) { const p = path.join(reqDir(base), f); if (Date.now() - fs.statSync(p).mtimeMs > 120000) fs.unlinkSync(p); } } catch {}
  return files.length;
}

// 결과 한 줄(패널/바 표시용)
function summarize(res) {
  if (!res) return '';
  const a = res.signaled.length ? `${res.signaled.length}개 재기동 요청` : '재기동할 claude 세션 없음';
  return a + (res.skipped.length ? ` · 건너뜀: ${res.skipped.join(', ')}` : '');
}

// bootstrap 의 감독 루프. spawn(argv, {env, cwd}) → 종료코드(null 이면 0). RESTART_CODE 이고 유효한 재기동 파일이 있을 때만
// 저장된 명령으로 다시 띄우고, 그 밖의 코드는 그대로 돌려준다. 파일 경로를 못 만들면(base 없음 등) 재기동 없이 한 번만 실행.
function supervise(argv, { spawn, base, env = process.env, cwd }) {
  for (;;) {
    const file = base ? newRestartFile(base) : null;
    const childEnv = { ...env };
    delete childEnv[ENV_FILE]; delete childEnv[ENV_PARENT];
    if (file) { childEnv[ENV_FILE] = file; childEnv[ENV_PARENT] = String(process.pid); }
    const code = spawn(argv, { env: childEnv, cwd });
    const spec = file && code === RESTART_CODE ? readRestartFile(file) : null;
    if (!spec) { if (file) try { fs.unlinkSync(file); } catch {} return code ?? 0; }
    argv = restartArgv(spec);
    cwd = spec.cwd && fs.existsSync(spec.cwd) ? spec.cwd : cwd;
  }
}

module.exports = { supervise, RESTART_CODE, ENV_FILE, ENV_PARENT, REBOOT_SIGNAL, newRestartFile, rebootable, writeRestartFile, readRestartFile, restartArgv, parseProfileArg, writeRequest, readResult, processRequests, summarize };
