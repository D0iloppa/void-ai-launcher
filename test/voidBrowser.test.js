'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vb-test-'));
const RUN = tmp();
process.env.VOID_BROWSER_RUN_BASE = RUN; // 평문 런타임 dir 을 테스트 전용 위치로
const vb = require('../lib/voidBrowser');
const store = require('../lib/voidBrowserStore');
const POSIX = process.platform !== 'win32'; // Windows has no POSIX modes (0700 is a no-op; plaintext temp dir is on disk, documented)
const PASS = 'correct horse battery';
const DEAD = 2 ** 22 + 12345; // 존재하지 않는 pid

const plainLeft = () => fs.readdirSync(RUN).filter(d => d.startsWith('void-browser-'));
// 프로필에 파일 1개를 심고 암호화 저장까지 거친다(= 크롬이 쿠키를 쓰고 정상 종료한 것과 동일 경로).
function seed(root, name, file, content) {
  const d = store.prepare(root, name);
  fs.writeFileSync(path.join(d, file), content);
  store.finalize(root, name, d);
}
const readBack = (root, name, file) => { const d = store.prepare(root, name); try { return fs.readFileSync(path.join(d, file), 'utf8'); } finally { store.wipe(d); } };

test('round-trip: seed → encrypted at rest (no plaintext, no key on disk) → decrypts back; caches excluded', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('work', { root });
  const d = store.prepare(root, 'work');
  fs.mkdirSync(path.join(d, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(d, 'Default', 'Cookies'), 'SESSION=topsecret-cookie');
  fs.mkdirSync(path.join(d, 'Default', 'Cache')); fs.writeFileSync(path.join(d, 'Default', 'Cache', 'big'), 'cachedata');
  store.finalize(root, 'work', d);
  assert.equal(fs.existsSync(d), false); // 평문 삭제
  const onDisk = fs.readdirSync(path.join(root, 'work')).map(f => fs.readFileSync(path.join(root, 'work', f))).join('');
  assert.equal(onDisk.includes('topsecret-cookie'), false);
  assert.equal(onDisk.includes(PASS), false);
  if (POSIX) assert.equal(fs.statSync(path.join(root, 'work')).mode & 0o777, 0o700);
  const d2 = store.prepare(root, 'work');
  assert.equal(fs.readFileSync(path.join(d2, 'Default', 'Cookies'), 'utf8'), 'SESSION=topsecret-cookie');
  assert.equal(fs.existsSync(path.join(d2, 'Default', 'Cache')), false);
  if (POSIX) assert.equal(fs.statSync(d2).mode & 0o777, 0o700);
  store.wipe(d2);
});

test('wrong passphrase rejected (unlock + per-profile), short passphrase rejected, locked blocks access', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('a', { root });
  store.lock();
  assert.throws(() => store.unlock(root, 'wrong passphrase!'), /틀렸습니다/);
  assert.throws(() => store.unlock(root, 'short'), /8자/);
  assert.throws(() => store.prepare(root, 'a'), /잠겨/);
  assert.equal(store.isUnlocked(), false);
  store.unlock(root, PASS);
  assert.doesNotThrow(() => store.wipe(store.prepare(root, 'a')));
});

test('tampered archive rejected; archive swapped between profiles rejected; no plaintext left behind', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('a', { root }); await vb.create('b', { root });
  seed(root, 'a', 'f', 'A-data'); seed(root, 'b', 'f', 'B-data');
  const file = path.join(root, 'a', 'profile.vbx'), orig = fs.readFileSync(file);
  const bad = Buffer.from(orig); bad[bad.length - 5] ^= 1; fs.writeFileSync(file, bad);
  assert.throws(() => store.prepare(root, 'a'), /변조/);
  fs.copyFileSync(path.join(root, 'b', 'profile.vbx'), file); // 다른 프로필 아카이브로 교체
  assert.throws(() => store.prepare(root, 'a'), /변조/);
  fs.writeFileSync(file, orig);
  assert.equal(readBack(root, 'a', 'f'), 'A-data');
  assert.deepEqual(plainLeft(), []);
});

test('finalize keeps previous archive (.prev) and never leaves .tmp; failed finalize keeps plaintext', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('p', { root });
  seed(root, 'p', 'f', 'v1'); seed(root, 'p', 'f', 'v2');
  assert.equal(readBack(root, 'p', 'f'), 'v2');
  assert.ok(fs.existsSync(path.join(root, 'p', 'profile.vbx.prev')));
  assert.equal(fs.existsSync(path.join(root, 'p', 'profile.vbx.tmp')), false);
  const d = store.prepare(root, 'p'); fs.writeFileSync(path.join(d, 'f'), 'v3');
  store.lock(); // 키가 사라진 상태에서 재암호화 시도 → 실패, 평문은 보존
  assert.throws(() => store.finalize(root, 'p', d), /잠겨/);
  assert.equal(fs.readFileSync(path.join(d, 'f'), 'utf8'), 'v3');
  store.unlock(root, PASS); store.finalize(root, 'p', d);
  assert.equal(readBack(root, 'p', 'f'), 'v3');
});

test('crash recovery: dead supervisor + stale plaintext → re-encrypted if unlocked, wiped if locked; archive intact', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('c', { root }); seed(root, 'c', 'f', 'old');
  const crash = (content) => {
    const d = store.prepare(root, 'c'); fs.writeFileSync(path.join(d, 'f'), content);
    fs.writeFileSync(path.join(root, 'c', 'state.json'), JSON.stringify({ supervisor: DEAD, pid: DEAD, port: null, runDir: d, startedAt: new Date().toISOString() }));
    return d;
  };
  let d = crash('new-login-cookie');
  assert.equal((await vb.status('c', { root })).stale, true);
  assert.equal(await vb.recover('c', { root }), 're-encrypted');
  assert.equal(fs.existsSync(d), false); assert.equal(fs.existsSync(path.join(root, 'c', 'state.json')), false);
  assert.equal(readBack(root, 'c', 'f'), 'new-login-cookie');
  d = crash('lost-if-locked'); store.lock();
  assert.equal(await vb.recover('c', { root }), 'wiped');
  assert.equal(fs.existsSync(d), false);
  store.unlock(root, PASS);
  assert.equal(readBack(root, 'c', 'f'), 'new-login-cookie'); // 마지막 정상 아카이브는 그대로
  assert.deepEqual(plainLeft(), []);
});

test('status: state whose plaintext is gone (reboot) is dropped; sweep() reports recoveries', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('s', { root }); await vb.create('t', { root });
  fs.writeFileSync(path.join(root, 's', 'state.json'), JSON.stringify({ supervisor: process.pid, pid: DEAD, runDir: path.join(RUN, 'gone'), startedAt: new Date().toISOString() }));
  assert.equal((await vb.status('s', { root })).running, false);
  assert.equal(fs.existsSync(path.join(root, 's', 'state.json')), false);
  const d = store.prepare(root, 't');
  fs.writeFileSync(path.join(root, 't', 'state.json'), JSON.stringify({ supervisor: DEAD, pid: DEAD, runDir: d, startedAt: new Date().toISOString() }));
  assert.deepEqual(await vb.sweep({ root }), [['t', 're-encrypted']]);
  assert.equal(fs.existsSync(d), false);
});

test('importProfile: encrypts a plain user-data-dir, deletes the plaintext (needs confirm); refuses dup', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  const src = tmp(); fs.mkdirSync(path.join(src, 'Default')); fs.writeFileSync(path.join(src, 'Default', 'Cookies'), 'old-login');
  await assert.rejects(vb.importProfile('imp', src, { root }), /confirm/);
  assert.ok(fs.existsSync(src));
  await vb.importProfile('imp', src, { root, confirm: true });
  assert.equal(fs.existsSync(src), false);
  assert.equal(readBack(root, 'imp', 'Default/Cookies'), 'old-login');
  await assert.rejects(vb.importProfile('imp', tmp(), { root, confirm: true }), /이미/);
});

test('CDP is off by default; setDebug allocates distinct ports; names validated; remove needs confirm', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  assert.equal((await vb.create('a', { root })).debug, false);
  await vb.create('b', { root });
  const st = await vb.status('a', { root });
  assert.deepEqual([st.running, st.debug, st.port], [false, false, null]);
  await assert.rejects(vb.create('a', { root }), /이미/);
  await assert.rejects(vb.create('../evil', { root }), /잘못된/);
  const pa = await vb.setDebug('a', true, { root }), pb = await vb.setDebug('b', true, { root });
  assert.notEqual(pa.port, pb.port);
  assert.equal((await vb.setDebug('a', false, { root })).debug, false);
  await assert.rejects(vb.remove('a', { root }), /confirm/);
  await vb.remove('a', { root, confirm: true });
  assert.deepEqual((await vb.list({ root })).map(s => s.name), ['b']);
});

test('status: live supervisor (no CDP) is running; debug profile needs CDP past startup grace', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('p', { root });
  const d = store.prepare(root, 'p'), f = path.join(root, 'p', 'state.json');
  fs.writeFileSync(f, JSON.stringify({ supervisor: process.pid, pid: process.pid, port: null, runDir: d, startedAt: new Date().toISOString() }));
  const s = await vb.status('p', { root });
  assert.deepEqual([s.running, s.cdp], [true, null]);
  fs.rmSync(f); store.wipe(d);
  const { port: p2 } = await vb.setDebug('p', true, { root });
  const d2 = store.prepare(root, 'p'), old = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(f, JSON.stringify({ supervisor: process.pid, pid: process.pid, port: p2, runDir: d2, startedAt: old }));
  assert.equal((await vb.status('p', { root })).stale, true); // 포트 무응답 → 낡은 기록
  const srv = http.createServer((q, r) => r.end('{}')); await new Promise(r => srv.listen(p2, '127.0.0.1', r));
  const s2 = await vb.status('p', { root }); srv.close();
  assert.deepEqual([s2.running, s2.cdp], [true, `http://127.0.0.1:${p2}`]);
  store.wipe(d2);
});

test('findBinary: env override, config override, platform candidates, error', () => {
  const root = tmp();
  const ex = (set) => (p) => set.includes(p);
  assert.equal(vb.findBinary({ env: { VOID_BROWSER_BIN: '/b' }, root, exists: ex(['/b']) }), '/b');
  assert.throws(() => vb.findBinary({ env: { VOID_BROWSER_BIN: '/nope' }, root, exists: ex([]) }), /없습니다/);
  fs.writeFileSync(path.join(root, 'config.json'), '{"bin":"/c"}');
  assert.equal(vb.findBinary({ env: {}, root, exists: ex(['/c']) }), '/c');
  const r2 = tmp();
  assert.equal(vb.findBinary({ env: {}, platform: 'linux', root: r2, exists: ex(['/usr/bin/google-chrome']), home: r2 }), '/usr/bin/google-chrome');
  assert.match(vb.findBinary({ env: { PROGRAMFILES: 'C:\\PF' }, platform: 'win32', root: r2, exists: () => true }), /chrome\.exe$/);
  assert.throws(() => vb.findBinary({ env: {}, platform: 'darwin', root: r2, exists: () => false }), /찾을 수 없습니다/);
});

test('cli: help/--help/-h and unknown subcommands print the Korean help without touching profiles', async () => {
  const out = []; const orig = console.log; console.log = (m) => out.push(m);
  try { for (const a of ['help', '--help', '-h', 'bogus']) await vb.cli([a]); } finally { console.log = orig; }
  assert.equal(out.length, 4);
  for (const o of out) { assert.equal(o, vb.HELP); }
  assert.match(vb.HELP, /start <이름> \[--headless\]/); assert.match(vb.HELP, /마스터 패스프레이즈/);
});
