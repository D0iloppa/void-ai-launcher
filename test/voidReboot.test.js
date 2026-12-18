'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const R = require('../lib/voidReboot');

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'void-rb-'));

test('parseProfileArg: --profile 은 소비하고 --resume 등은 통과', () => {
  assert.deepEqual(R.parseProfileArg(['--profile', 'work', '--resume', 'abc', '-x']), { profile: 'work', login: null, rest: ['--resume', 'abc', '-x'], error: false });
  assert.deepEqual(R.parseProfileArg(['--resume', 'abc', '--profile=work']), { profile: 'work', login: null, rest: ['--resume', 'abc'], error: false });
  assert.deepEqual(R.parseProfileArg(['a', 'b']), { profile: null, login: null, rest: ['a', 'b'], error: false });
  assert.deepEqual(R.parseProfileArg(['--profile', 'a', '--login', 'b', '-x']), { profile: 'a', login: 'b', rest: ['-x'], error: false });
  assert.equal(R.parseProfileArg(['--profile', 'a', '--login=b']).login, 'b');
  assert.equal(R.parseProfileArg(['--profile', 'a', '--login']).error, true);
});
test('parseProfileArg: 값이 없으면 error', () => {
  assert.equal(R.parseProfileArg(['--profile']).error, true);
  assert.equal(R.parseProfileArg(['--profile', '--resume']).error, true);
  assert.equal(R.parseProfileArg(['--profile=']).error, true);
});

test('restartArgv: resume 있으면 붙이고 없으면 새 세션', () => {
  assert.deepEqual(R.restartArgv({ tool: 'claude', profile: 'p', sessionId: 'id1', args: ['--model', 'x'] }), ['claude', '--profile', 'p', '--resume', 'id1', '--model', 'x']);
  assert.deepEqual(R.restartArgv({ tool: 'claude', profile: 'p', sessionId: null, args: [] }), ['claude', '--profile', 'p']);
  // soft override 는 R 에서 유지(--login), 새 실행(override 없음)엔 붙지 않는다
  assert.deepEqual(R.restartArgv({ tool: 'claude', profile: 'p', login: 'q', sessionId: 'id1', args: [] }), ['claude', '--profile', 'p', '--login', 'q', '--resume', 'id1']);
});

test('재기동 파일: 쓰기 → 읽기 → 삭제, 깨진 파일은 null', () => {
  const base = mk(), f = R.newRestartFile(base);
  const spec = { tool: 'claude', profile: 'p', sessionId: 's', args: ['--a'], cwd: '/w' };
  R.writeRestartFile(f, spec);
  assert.deepEqual(R.readRestartFile(f), spec);
  assert.equal(fs.existsSync(f), false);
  assert.equal(R.readRestartFile(f), null);
  fs.writeFileSync(f, '{bad'); assert.equal(R.readRestartFile(f), null); assert.equal(fs.existsSync(f), false);
});

test('재기동 파일: 동시 두 개가 섞이지 않는다', () => {
  const base = mk(), a = R.newRestartFile(base, 100), b = R.newRestartFile(base, 100);
  assert.notEqual(a, b);
  R.writeRestartFile(a, { tool: 'claude', profile: 'A', sessionId: '1', args: [], cwd: '/a' });
  R.writeRestartFile(b, { tool: 'claude', profile: 'B', sessionId: '2', args: [], cwd: '/b' });
  assert.equal(R.readRestartFile(b).profile, 'B');
  assert.equal(R.readRestartFile(a).profile, 'A');
});

test('rebootable: 부모 pid 가 일치할 때만', () => {
  assert.equal(R.rebootable({ [R.ENV_FILE]: '/x', [R.ENV_PARENT]: '5' }, 5), true);
  assert.equal(R.rebootable({ [R.ENV_FILE]: '/x', [R.ENV_PARENT]: '5' }, 6), false);
  assert.equal(R.rebootable({}, 5), false);
});

test('supervise: 일반 종료코드는 그대로 반환하고 재기동하지 않는다', () => {
  for (const code of [0, 1, 2, 130, null]) {
    const calls = [];
    const out = R.supervise(['claude'], { base: mk(), spawn: (a) => { calls.push(a); return code; } });
    assert.equal(out, code ?? 0);
    assert.equal(calls.length, 1);
  }
});
test('supervise: RESTART_CODE 면 저장된 명령으로 새로 띄우고 env 에 파일 경로를 준다', () => {
  const base = mk(), calls = [];
  const out = R.supervise(['claude', '--profile', 'p'], {
    base, cwd: '/start',
    spawn: (a, o) => {
      calls.push({ a, o });
      if (calls.length === 1) {
        assert.equal(o.env[R.ENV_PARENT], String(process.pid));
        R.writeRestartFile(o.env[R.ENV_FILE], { tool: 'claude', profile: 'p', sessionId: 'sid', args: ['--x'], cwd: os.tmpdir() });
        return R.RESTART_CODE;
      }
      return 3;
    },
  });
  assert.equal(out, 3);
  assert.deepEqual(calls[1].a, ['claude', '--profile', 'p', '--resume', 'sid', '--x']);
  assert.equal(calls[1].o.cwd, os.tmpdir());
  assert.notEqual(calls[0].o.env[R.ENV_FILE], calls[1].o.env[R.ENV_FILE]);
  assert.deepEqual(fs.readdirSync(path.join(base, 'restart')), []); // 파일 남지 않음
});
test('supervise: RESTART_CODE 인데 파일이 없으면 재기동 없이 종료', () => {
  let n = 0;
  assert.equal(R.supervise(['claude'], { base: mk(), spawn: () => { n++; return R.RESTART_CODE; } }), R.RESTART_CODE);
  assert.equal(n, 1);
});

test('a: 요청 처리 — 재기동 가능 claude 에만 신호, 나머지는 건너뜀 목록', () => {
  const base = mk(), id = R.writeRequest(base), sent = [];
  const peers = [
    { pid: 1, tool: 'claude', session: 'A', reboot: true },
    { pid: 2, tool: 'claude', session: 'B', reboot: true },
    { pid: 3, tool: 'codex', session: 'C' },
    { pid: 4, tool: 'claude', session: null },   // 재기동 불가(일반/익명)
    { pid: 5, tool: null },                        // 메뉴
  ];
  assert.equal(R.processRequests(base, peers, (pid, sig) => sent.push([pid, sig])), 1);
  assert.deepEqual(sent, [[1, 'SIGUSR2'], [2, 'SIGUSR2']]);
  const res = R.readResult(base, id);
  assert.deepEqual(res, { signaled: ['claude[A]', 'claude[B]'], skipped: ['codex[C]', 'claude'] });
  assert.match(R.summarize(res), /2개 재기동 요청 · 건너뜀: codex\[C\], claude/);
  assert.equal(R.readResult(base, id), null);
  assert.equal(R.processRequests(base, peers, () => assert.fail()), 0);
});

test('void claude --profile <없는 이름>: 메뉴 없이 명확한 오류', () => {
  const root = mk();
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'launcher.js'), '--embedded', 'claude', '--profile', 'nope-xyz'], { env: { ...process.env, XDG_CONFIG_HOME: root }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /프로필 'nope-xyz' 이 없습니다/);
  const r2 = spawnSync(process.execPath, [path.join(__dirname, '..', 'launcher.js'), '--embedded', 'claude', '--profile'], { env: { ...process.env, XDG_CONFIG_HOME: root }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /사용법/);
  fs.rmSync(root, { recursive: true, force: true });
});
