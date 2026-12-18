'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const X = require('../lib/sessionSwitch');

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'void-sw-'));
const T = (s) => new Date(s);
function jl(dir, cwd, id, mtime) {
  const d = path.join(dir, X.encodeCwd(cwd)); fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, id + '.jsonl'); fs.writeFileSync(f, '{}\n'); fs.utimesSync(f, mtime, mtime); return f;
}

test('encodeCwd: 영숫자 외 전부 -', () => {
  assert.equal(X.encodeCwd('/home/doil/.orca/bots/bot'), '-home-doil--orca-bots-bot');
  assert.equal(X.encodeCwd('F:\\DEV\\my_app'), 'F--DEV-my-app');
});

test('resolveSession: 아는 id 가 가장 최근이면 그 id', () => {
  const p = mk(), cwd = '/w/x';
  jl(p, cwd, 'old', T('2026-01-01T00:00:00Z')); jl(p, cwd, 'known', T('2026-01-02T00:00:00Z'));
  assert.deepEqual(X.resolveSession({ projectsDir: p, cwd, knownId: 'known' }), { id: 'known', exists: true, source: 'known' });
});
test('resolveSession: /clear 로 새 id 가 생겼으면(아는 id 가 더 오래됨) 가장 최근 jsonl', () => {
  const p = mk(), cwd = '/w/x';
  jl(p, cwd, 'known', T('2026-01-01T00:00:00Z')); jl(p, cwd, 'cleared', T('2026-01-03T00:00:00Z'));
  assert.equal(X.resolveSession({ projectsDir: p, cwd, knownId: 'known' }).id, 'cleared');
  assert.equal(X.resolveSession({ projectsDir: p, cwd, knownId: null }).id, 'cleared'); // --continue/선택창 resume
});
test('resolveSession: 첫 메시지 전(아는 id 의 jsonl 없음)이면 남의 세션을 고르지 않고 exists:false', () => {
  const p = mk(), cwd = '/w/x';
  jl(p, cwd, 'unrelated', T('2026-01-03T00:00:00Z'));
  assert.deepEqual(X.resolveSession({ projectsDir: p, cwd: '/w/y', knownId: 'k' }), { id: 'k', exists: false, source: 'known' });
  assert.equal(X.resolveSession({ projectsDir: p, cwd: '/w/y', knownId: null }).id, null);
});
test('resolveSession: 다른 cwd 의 세션은 후보가 아니다', () => {
  const p = mk(); jl(p, '/a', 's', T('2026-01-01T00:00:00Z'));
  assert.equal(X.resolveSession({ projectsDir: p, cwd: '/b', knownId: null }).id, null);
});

test('resolveSession: 같은 폴더에 다른 void 의 대화가 더 최신이어도 pidfile 의 id', () => {
  const p = mk(), cwd = '/w/x', mine = 'a3f2c3bf-0000-4000-8000-000000000001', other = 'f28b3e9f-0000-4000-8000-000000000002';
  jl(p, cwd, '01ae4272-0000-4000-8000-000000000000', T('2026-01-01T00:00:00Z')); // 계정 간 복사 전 옛 id(아는 id)
  jl(p, cwd, mine, T('2026-01-02T00:00:00Z')); jl(p, cwd, other, T('2026-01-03T00:00:00Z'));
  const r = X.resolveSession({ projectsDir: p, cwd, knownId: '01ae4272-0000-4000-8000-000000000000', pidSession: { sessionId: mine } });
  assert.deepEqual(r, { id: mine, exists: true, source: 'pidfile' });
  // pidfile 이 없으면 기존 규칙(가장 최근)
  assert.equal(X.resolveSession({ projectsDir: p, cwd, knownId: null, pidSession: null }).id, other);
  // pidfile 의 id 에 jsonl 이 없으면(첫 메시지 전 등) 기존 규칙
  assert.equal(X.resolveSession({ projectsDir: p, cwd, knownId: mine, pidSession: { sessionId: 'b0000000-0000-4000-8000-000000000003' } }).id, other);
});
test('readPidSession/pidTracker: 살아 있을 때 읽은 내용을 파일이 지워진 뒤에도 기억', () => {
  const dir = mk(); fs.mkdirSync(path.join(dir, 'sessions'));
  const f = path.join(dir, 'sessions', '4242.json');
  fs.writeFileSync(f, JSON.stringify({ pid: 4242, sessionId: 's1', status: 'idle' }));
  assert.equal(X.readPidSession(dir, 4242).sessionId, 's1');
  assert.equal(X.readPidSession(dir, 4243), null);
  const t = X.pidTracker(); t.note(4242);
  assert.equal(t.read(dir).sessionId, 's1');
  fs.rmSync(f); // claude 정상 종료
  assert.equal(t.read(dir).sessionId, 's1');
  t.note(5000); assert.equal(t.read(dir), null); // 새 child 면 초기화
});

test('인자: 세션 플래그만 제거, 나머지 유지', () => {
  const a = ['--model', 'x', '--resume', '11111111-1111-1111-1111-111111111111', '-c', '--session-id', 'z', '--dangerously-skip-permissions', '--resume=q'];
  assert.deepEqual(X.stripSessionArgs(a), ['--model', 'x', '--dangerously-skip-permissions']);
  assert.deepEqual(X.stripSessionArgs(['--resume', '--verbose']), ['--verbose']); // 값 없는 --resume
});
test('withSessionId: 새 세션이면 uuid 부여, resume/continue/-p 면 그대로', () => {
  const r = X.withSessionId(['--verbose']);
  assert.equal(r.args[1], '--session-id'); assert.match(r.knownId, /^[0-9a-f-]{36}$/); assert.equal(r.args[2], r.knownId);
  assert.deepEqual(X.withSessionId(['-c']).args, ['-c']);
  assert.deepEqual(X.withSessionId(['-p', 'hi']).args, ['-p', 'hi']);
  const id = '22222222-2222-2222-2222-222222222222';
  assert.equal(X.withSessionId(['--resume', id]).knownId, id);
  assert.equal(X.withSessionId(['--resume']).knownId, null);
});
test('resumeArgs: 이어갈 파일이 있으면 --resume, 없으면 같은 id 로 새로 시작, id 없으면 원본', () => {
  assert.deepEqual(X.resumeArgs(['-c', '--v'], { id: 'i', exists: true }), ['--v', '--resume', 'i']);
  assert.deepEqual(X.resumeArgs(['--session-id', 'i', '--v'], { id: 'i', exists: false }), ['--v', '--session-id', 'i']);
  assert.deepEqual(X.resumeArgs(['-c'], { id: null }), ['-c']);
});

test('pickNext: 우선순위 순서, 현재/한도/로그인 안 됨/미공유는 건너뜀', () => {
  const c = [{ name: 'a', ok: true, limited: false }, { name: 'b', ok: true, limited: true }, { name: 'c', ok: false, limited: false }, { name: 'd', ok: true, limited: false }];
  assert.equal(X.pickNext(['a', 'b', 'c', 'd'], 'a', c), 'd');
  assert.equal(X.pickNext(['b', 'c'], 'a', c), null);
  assert.equal(X.pickNext([], 'a', c), null);
});
test('atLimit: 100% 이고 리셋 전일 때만', () => {
  const now = 1000;
  assert.equal(X.atLimit({ session: { usedPercent: 100, resetsAt: 2000 } }, now), true);
  assert.equal(X.atLimit({ session: { usedPercent: 100, resetsAt: 500 } }, now), false);
  assert.equal(X.atLimit({ weekly: { usedPercent: 100, resetsAt: null } }, now), true);
  assert.equal(X.atLimit({ session: { usedPercent: 40 } }, now), false);
  assert.equal(X.atLimit(null, now), false);
});
test('underCap: 시간당 상한', () => {
  const n = 10 * 3600e3;
  assert.equal(X.underCap([n - 1000, n - 2000, n - 3000], n, 3), false);
  assert.equal(X.underCap([n - 1000, n - 2000, n - 2 * 3600e3], n, 3), true);
});
test('looksBusy', () => {
  assert.equal(X.looksBusy('', 100), true);
  assert.equal(X.looksBusy('✻ Thinking… (esc to interrupt)', 9999), true);
  assert.equal(X.looksBusy('> ', 9999), false);
});
test('seedTrust: 현재 프로필에서 신뢰된 cwd 만, 그 필드 하나만 옮긴다', () => {
  const a = mk(), b = mk(), cwd = '/w/x';
  fs.writeFileSync(path.join(a, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
  fs.writeFileSync(path.join(b, '.claude.json'), JSON.stringify({ oauthAccount: { k: 1 }, projects: { [cwd]: { allowedTools: ['x'] } } }));
  assert.equal(X.seedTrust(a, b, cwd), true);
  const j = JSON.parse(fs.readFileSync(path.join(b, '.claude.json'), 'utf8'));
  assert.deepEqual(j.projects[cwd], { allowedTools: ['x'], hasTrustDialogAccepted: true });
  assert.deepEqual(j.oauthAccount, { k: 1 });
  assert.equal(X.seedTrust(a, b, cwd), false); // 이미 있으면 no-op
  assert.equal(X.seedTrust(a, b, '/other'), false);
});
test('limitHitSince: 시작 이후 한도 이벤트만(replay 된 옛 이벤트는 무시)', () => {
  const d = mk(), f = path.join(d, 's.jsonl');
  const line = (ts) => JSON.stringify({ timestamp: ts, isApiErrorMessage: true, apiErrorStatus: 429, message: { content: [{ type: 'text', text: "You've hit your session limit · resets 7:30pm (Asia/Seoul)" }] } });
  fs.writeFileSync(f, line('2026-01-01T00:00:00Z') + '\n');
  const since = Date.parse('2026-01-02T00:00:00Z');
  assert.equal(X.limitHitSince(f, since), null);
  fs.appendFileSync(f, line('2026-01-02T01:00:00Z') + '\n');
  assert.ok(X.limitHitSince(f, since));
});

test('orderTargets: 이름 오름차순, 현재 프로필만 맨 끝', () => {
  const rows = ['wellconn', 'alpha', 'user6', 'user5'].map(name => ({ name }));
  assert.deepEqual(X.orderTargets(rows, 'alpha').map(r => r.name), ['user5', 'user6', 'wellconn', 'alpha']);
  assert.deepEqual(X.orderTargets(rows, 'user6').map(r => r.name), ['alpha', 'user5', 'wellconn', 'user6']);
  assert.deepEqual(X.orderTargets(rows, 'none').map(r => r.name), ['alpha', 'user5', 'user6', 'wellconn']); // 현재가 목록에 없으면 정렬만
});
test('cycle: 끝에서 → 는 처음, 처음에서 ← 는 끝', () => {
  assert.equal(X.cycle(2, 1, 3), 0);
  assert.equal(X.cycle(0, -1, 3), 2);
  assert.equal(X.cycle(1, 1, 3), 2);
  assert.equal(X.cycle(1, -1, 3), 0);
});
test('createSwitcher.targets: 정렬·현재 맨 끝(전환 불가)·처음 선택은 현재가 아님', () => {
  const root = mk();
  const dirs = {};
  for (const n of ['c', 'a', 'b']) { dirs[n] = path.join(root, n); fs.mkdirSync(dirs[n]); fs.writeFileSync(path.join(dirs[n], '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x' } })); }
  const shared = path.join(root, 'shared'); fs.mkdirSync(shared);
  for (const n of Object.keys(dirs)) fs.symlinkSync(shared, path.join(dirs[n], 'projects'), 'dir');
  const sessions = ['c', 'a', 'b'].map(n => ({ name: n, toolCommand: 'claude', configDir: dirs[n] }));
  const sw = X.createSwitcher({ tool: {}, baseArgs: [], current: 'a', sessions: () => sessions, usageOf: () => null, config: () => ({}) });
  const t = sw.targets();
  assert.deepEqual(t.map(x => x.name), ['b', 'c', 'a']);
  assert.equal(t[0].current, false); assert.equal(t[0].ok, true);
  assert.equal(t[2].current, true); assert.equal(t[2].ok, false); // 현재는 전환 대상이 아님
  assert.deepEqual(sw.candidates().map(x => x.name), ['b', 'c']);
});

test('pickNotifyChannel: 지정 채널(켜짐) 우선, 아니면 켜진 첫 채널, 없으면 null', () => {
  const ch = [{ node_key: 'a', enabled: false }, { node_key: 'b', enabled: true }, { node_key: 'c', enabled: true }];
  assert.equal(X.pickNotifyChannel(ch, 'c'), 'c');
  assert.equal(X.pickNotifyChannel(ch, 'a'), 'b'); // 꺼진 지정 채널은 건너뜀
  assert.equal(X.pickNotifyChannel(ch, ''), 'b');
  assert.equal(X.pickNotifyChannel([], ''), null);
});
test('notifyConsentWait: 켜져 있고 채널이 있을 때만 한 건 큐잉, 설정 off/채널 없음/오류는 조용히 false', () => {
  const sent = [];
  const vn = { listChannels: () => [{ node_key: 'tg', enabled: true }], notify: (o) => sent.push(o) };
  assert.equal(X.notifyConsentWait('x', { notify: true, notifyChannel: '' }, vn), true);
  assert.deepEqual(sent.map(o => o.provider_key), ['tg']);
  assert.equal(X.notifyConsentWait('x', { notify: false }, vn), false);
  assert.equal(X.notifyConsentWait('x', { notify: true }, { listChannels: () => [], notify: () => { throw new Error('no'); } }), false);
  assert.equal(X.notifyConsentWait('x', { notify: true }, { listChannels: () => { throw new Error('boom'); } }), false);
  assert.equal(sent.length, 1);
});

// ── soft: 로그인 뷰 ──
function softFixture() {
  const root = mk(), dirs = {};
  for (const n of ['a', 'b', 'c']) { dirs[n] = path.join(root, n); fs.mkdirSync(dirs[n]); }
  for (const n of ['a', 'b']) fs.writeFileSync(path.join(dirs[n], '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake-' + n } }));
  const shared = path.join(root, 'shared'); fs.mkdirSync(shared);
  for (const n of Object.keys(dirs)) fs.symlinkSync(shared, path.join(dirs[n], 'projects'), 'dir');
  const sessions = ['a', 'b', 'c'].map(n => ({ name: n, toolCommand: 'claude', configDir: dirs[n] }));
  return { root, dirs, sessions };
}
const credOf = (view) => JSON.parse(fs.readFileSync(path.join(view, '.credentials.json'), 'utf8')).claudeAiOauth.accessToken;

test('로그인 뷰: 만들기·원자 교체·지우기 — 대상 폴더는 건드리지 않는다, 죽은 pid 의 뷰는 정리', () => {
  const { root, dirs } = softFixture();
  const base = path.join(root, 'views'); fs.mkdirSync(base);
  fs.symlinkSync(dirs.a, path.join(base, '999999999-dead'), 'dir'); // 없는 pid
  const v = X.createLoginView(dirs.a, base);
  assert.equal(fs.existsSync(path.join(base, '999999999-dead')), false);
  assert.equal(credOf(v), 'fake-a');
  X.pointLoginView(v, dirs.b);
  assert.equal(credOf(v), 'fake-b');
  // 뷰를 통한 temp+rename 쓰기(claude 의 갱신 방식)는 진짜 로그인 폴더 안에서 일어나고 뷰는 링크로 남는다
  fs.writeFileSync(path.join(v, '.credentials.json.tmp'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake-b2' } }));
  fs.renameSync(path.join(v, '.credentials.json.tmp'), path.join(v, '.credentials.json'));
  assert.equal(fs.lstatSync(v).isSymbolicLink(), true);
  assert.equal(credOf(dirs.b), 'fake-b2');
  assert.equal(credOf(dirs.a), 'fake-a');
  X.removeLoginView(v);
  assert.equal(fs.existsSync(v), false);
  assert.equal(credOf(dirs.b), 'fake-b2');
});

test('soft: 로그인만 바뀌고 프로필·바인딩은 그대로, 기본 로그인 복귀, hard 는 override 를 푼다', { skip: !X.softSupported() }, () => {
  const { root, dirs, sessions } = softFixture();
  const view = X.createLoginView(dirs.a, path.join(root, 'views'));
  const sessCopy = JSON.stringify(sessions);
  const sw = X.createSwitcher({ tool: {}, baseArgs: [], current: 'a', loginView: view, sessions: () => sessions, usageOf: () => null, config: () => ({}),
    labelFor: (n, l) => `[${n}${l !== n ? ' · 로그인 ' + l : ''}]`, makeEnv: () => ({}), cwd: root });
  let t = sw.targets();
  const row = (n) => t.find(x => x.name === n);
  assert.equal(row('a').softOk, false); assert.equal(row('a').softReason, '현재 로그인');
  assert.equal(row('b').softOk, true);
  assert.equal(row('c').softOk, false); assert.equal(row('c').softReason, '로그인 없음');
  const r = sw.soft('b');
  assert.equal(r.label, '[a · 로그인 b]');
  assert.equal(sw.current, 'a'); assert.equal(sw.login, 'b');
  assert.equal(credOf(view), 'fake-b');
  assert.equal(JSON.stringify(sessions), sessCopy); // 바인딩(세션 레코드)은 저장·변경하지 않는다
  assert.deepEqual({ p: sw.rebootState().profile, l: sw.rebootState().login }, { p: 'a', l: 'b' }); // R 은 override 를 넘긴다
  t = sw.targets();
  assert.equal(row('a').softOk, true); // 현재 프로필 줄 = 기본 로그인으로 복귀
  assert.equal(row('b').softOk, false);
  sw.soft('a');
  assert.equal(sw.label(), '[a]'); assert.equal(credOf(view), 'fake-a');
  sw.soft('b');
  const p = sw.prepare('b');
  assert.ok(p);
  assert.equal(sw.current, 'b'); assert.equal(sw.login, 'b'); assert.equal(p.label, '[b]');
  assert.equal(credOf(view), 'fake-b');
});

test('soft 불가: 로그인 뷰 없음 / 토큰 연결 세션', () => {
  const { sessions } = softFixture();
  const sw = X.createSwitcher({ tool: {}, baseArgs: [], current: 'a', sessions: () => sessions, usageOf: () => null, config: () => ({}), labelFor: () => '' });
  assert.equal(sw.targets().every(x => !x.softOk), true);
  assert.equal(sw.soft('b'), null);
  const linked = sessions.map(s => s.name === 'a' ? { ...s, tokenService: 'anthropic', tokenAlias: 'x' } : s);
  const sw2 = X.createSwitcher({ tool: {}, baseArgs: [], current: 'a', loginView: '/nonexistent', sessions: () => linked, usageOf: () => null, config: () => ({}), labelFor: () => '' });
  assert.equal(sw2.targets().find(x => x.name === 'b').softReason, '토큰 연결 세션');
});
