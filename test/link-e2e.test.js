'use strict';
/*
 * End-to-end: two void installs (separate XDG_CONFIG_HOME + message DB each) joined by a fake ssh
 * (test-fixtures/link/fake-ssh.js) that runs the real `bootstrap.js link serve --stdio` as the
 * "remote" side. The dialling side runs the real link manager (what voidemon runs).
 */
const os = require('os'), fs = require('fs'), path = require('path');
const { spawn, execFile } = require('child_process');
const test = require('node:test');
const assert = require('node:assert');
// the fake ssh is a shebang script, which Windows cannot spawn
const e2e = process.platform === 'win32' ? test.skip : test;

const REPO = path.join(__dirname, '..');
const FIX = path.join(REPO, 'test-fixtures', 'link');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'void-link-e2e-'));
const procs = [];
test.after(() => { for (const p of procs) { try { p.kill('SIGTERM'); } catch {} } fs.rmSync(TMP, { recursive: true, force: true }); });

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 20000, what = 'condition') {
  const t = Date.now(); let last;
  while (Date.now() - t < ms) { try { last = await fn(); if (last) return last; } catch {} await wait(100); }
  throw new Error(`timeout waiting for ${what}`);
}

function mkInstall(name) {
  const dir = path.join(TMP, name); fs.mkdirSync(dir, { recursive: true });
  const inst = {
    name, dir, xdg: path.join(dir, 'xdg'), db: path.join(dir, 'msgs.db'), log: [],
    id: `${name}-host-${process.pid}`, // a live "void instance" in this install's registry (our own pid)
  };
  inst.env = { ...process.env, XDG_CONFIG_HOME: inst.xdg, VOID_MESSAGES_DB: inst.db, VOID_LINK_NAME: name, VOID_REPO: REPO, VOID_LINK_BACKOFF_BASE_MS: '150', VOID_LINK_BACKOFF_CAP_MS: '600', VOID_LINK_BACKOFF_PERM_MS: '300' };
  const reg = path.join(inst.xdg, 'void-launcher', 'mail', 'registry'); fs.mkdirSync(reg, { recursive: true });
  fs.writeFileSync(path.join(reg, inst.id + '.json'), JSON.stringify({ id: inst.id, label: name, pid: process.pid, cwd: '/home/u/proj-' + name, tool: 'claude', session: 'work' }));
  return inst;
}
// the fake ssh that "connects" `from` to `to`
const sshEnv = (to, extra = {}) => ({ VOID_LINK_SSH: path.join(FIX, 'fake-ssh.js'), FAKE_SSH_REMOTE_XDG: to.xdg, FAKE_SSH_REMOTE_DB: to.db, FAKE_SSH_REMOTE_NAME: to.name, ...extra });

function cli(inst, args, extraEnv = {}) {
  return new Promise(res => execFile(process.execPath, [path.join(FIX, 'void-cli.js'), ...args], { env: { ...inst.env, ...extraEnv }, encoding: 'utf8', timeout: 30000 },
    (err, stdout, stderr) => res({ code: err ? err.code : 0, out: stdout + stderr })));
}
function startManager(inst, to, extra = {}) {
  const p = spawn(process.execPath, [path.join(FIX, 'run-manager.js')], { env: { ...inst.env, ...sshEnv(to, extra) }, stdio: ['ignore', 'ignore', 'pipe'] });
  p.stderr.on('data', d => inst.log.push(...d.toString().split('\n').filter(Boolean)));
  procs.push(p);
  p.stopAndWait = () => new Promise(r => { p.once('exit', r); p.kill('SIGTERM'); });
  return p;
}
function inbox(inst, id = inst.id) {
  return new Promise(res => execFile(process.execPath, [path.join(FIX, 'inbox.js'), id], { env: inst.env, encoding: 'utf8' }, (e, out) => { try { res(JSON.parse(out)); } catch { res(null); } }));
}
const linkAdd = (inst, name, to) => cli(inst, ['add', name, 'fakehost', '--remote-void', path.join(FIX, 'void-bin')]);
const peersOnline = async (inst, alias) => (await cli(inst, ['peers'])).out.includes(`${alias}  ● 온라인`);
const sessionCount = inst => { try { return fs.readdirSync(path.join(inst.xdg, 'void-launcher', 'link', 'sessions')).length; } catch { return 0; } };

e2e('e2e: connect through banner noise, presence both ways, messages both ways (Korean, escapes stripped), kill/recover', { timeout: 120000 }, async () => {
  const A = mkInstall('alpha'), B = mkInstall('beta');
  const pidfile = path.join(TMP, 'ssh.pid');
  assert.strictEqual((await linkAdd(A, 'b')).code, 0);
  const mgr = startManager(A, B, { FAKE_SSH_MODE: 'noise', FAKE_SSH_PIDFILE: pidfile });

  // connected despite a login banner/motd on the remote's stdout
  await until(() => peersOnline(A, 'b'), 20000, 'A sees b online');
  // presence: A sees B's instance, B sees A's (B never dialled: inbound peer, named by its hello)
  const aPeers = (await cli(A, ['peers'])).out;
  assert.match(aPeers, new RegExp(`b/${B.id}\\s+claude · work · proj-beta`));
  await until(async () => (await cli(B, ['peers'])).out.includes(`alpha/${A.id}`), 10000, 'B sees A instance');

  // A → B : delivered only once stored; Korean + hostile escapes
  const hostile = '안녕하세요 \x1b[31m빨강\x1b[0m \x1b]0;pwned\x07 끝 😀';
  const sent = await cli(A, ['send', `b/${B.id}`, hostile]);
  assert.match(sent.out, /✓ 전달됨/);
  const inB = await inbox(B);
  assert.strictEqual(inB.length, 1);
  assert.strictEqual(inB[0].body, '안녕하세요 빨강  끝 😀');
  assert.strictEqual(inB[0].origin.host, 'alpha');
  assert.strictEqual(inB[0].seedType, 'msg');
  assert.ok(!/\x1b|\x07/.test(JSON.stringify(inB)));

  // B → A over the same connection (B's `serve` process drains B's outbox)
  const back = await cli(B, ['send', `alpha/${A.id}`, '역방향: 서버에서 메인PC로']);
  assert.match(back.out, /✓ 전달됨/);
  const inA = await inbox(A);
  assert.strictEqual(inA.length, 1);
  assert.strictEqual(inA[0].body, '역방향: 서버에서 메인PC로');
  assert.strictEqual(inA[0].origin.host, 'b', 'origin host is the local alias of the link');

  // offline: disconnect → queued truthfully → connect → delivered
  assert.match((await cli(A, ['disconnect', 'b'])).out, /꺼짐/);
  await until(async () => !(await peersOnline(A, 'b')), 15000, 'link down');
  const q = await cli(A, ['send', `b/${B.id}`, '오프라인 중 보냄'], { SEND_WAIT_MS: '300' });
  assert.match(q.out, /대기열에 저장됨/);
  assert.doesNotMatch(q.out, /전달됨/);
  assert.strictEqual((await inbox(B)).length, 1, 'nothing delivered while offline');
  await cli(A, ['connect', 'b']);
  await until(async () => (await inbox(B)).length === 2, 20000, 'queued message delivered after reconnect');
  assert.ok((await inbox(B)).some(m => m.body === '오프라인 중 보냄'));

  // kill the ssh connection hard, with messages queued → recovered, nothing lost, nothing duplicated
  const ids = [];
  for (let i = 0; i < 6; i++) { await cli(A, ['send', `b/${B.id}`, `kill-test-${i}`], { SEND_WAIT_MS: '0' }); ids.push(`kill-test-${i}`); }
  try { process.kill(Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL'); } catch {}
  await until(async () => { const m = await inbox(B); return ids.every(b => m.some(x => x.body === b)); }, 30000, 'all queued messages arrive after the kill');
  const final = await inbox(B);
  for (const b of ids) assert.strictEqual(final.filter(x => x.body === b).length, 1, b + ' exactly once');
  assert.ok(A.log.some(l => /retrying|online/.test(l)));
  await mgr.stopAndWait();
});

e2e('e2e: connection cut after ~800 bytes of every connection — at-least-once with dedupe: all 12 delivered exactly once', { timeout: 120000 }, async () => {
  const A = mkInstall('gamma'), B = mkInstall('delta');
  await linkAdd(A, 'd');
  const mgr = startManager(A, B, { FAKE_SSH_DROP_AFTER_BYTES: '800' });
  await until(() => peersOnline(A, 'd'), 20000, 'first connect');
  const bodies = Array.from({ length: 12 }, (_, i) => `drop-${i}-한글`);
  for (const b of bodies) await cli(A, ['send', `d/${B.id}`, b], { SEND_WAIT_MS: '0' });
  await until(async () => { const m = await inbox(B); return m && bodies.every(b => m.some(x => x.body === b)); }, 60000, 'everything delivered despite cuts');
  const m = await inbox(B);
  for (const b of bodies) assert.strictEqual(m.filter(x => x.body === b).length, 1, b);
  const reconnects = A.log.filter(l => /online/.test(l)).length;
  assert.ok(reconnects >= 2, `expected several reconnects, saw ${reconnects}`);
  await mgr.stopAndWait();
});

e2e('e2e: both installs add each other → exactly one connection survives, the one dialled by the smaller id; messages flow', { timeout: 120000 }, async () => {
  const A = mkInstall('east'), B = mkInstall('west');
  await linkAdd(A, 'w'); await linkAdd(B, 'e');
  const mA = startManager(A, B), mB = startManager(B, A);
  await until(async () => (await peersOnline(A, 'w')) && (await peersOnline(B, 'e')), 25000, 'both online');
  await wait(3500); // let the duplicate resolve and stay resolved
  assert.strictEqual(sessionCount(A), 1, 'A holds one session');
  assert.strictEqual(sessionCount(B), 1, 'B holds one session');
  const idOf = i => JSON.parse(fs.readFileSync(path.join(i.xdg, 'void-launcher', 'link', 'identity.json'), 'utf8')).installId;
  const [ia, ib] = [idOf(A), idOf(B)];
  const survivor = fs.readdirSync(path.join(A.xdg, 'void-launcher', 'link', 'sessions')).map(f => JSON.parse(fs.readFileSync(path.join(A.xdg, 'void-launcher', 'link', 'sessions', f), 'utf8')))[0];
  assert.strictEqual(survivor.role, ia < ib ? 'dial' : 'serve', 'the surviving connection was dialled by the smaller install id');
  assert.match((await cli(A, ['send', `w/${B.id}`, 'a→b dup-test'])).out, /✓ 전달됨/);
  assert.match((await cli(B, ['send', `e/${A.id}`, 'b→a dup-test'])).out, /✓ 전달됨/);
  assert.strictEqual((await inbox(B)).length, 1); assert.strictEqual((await inbox(A)).length, 1);
  await mA.stopAndWait(); await mB.stopAndWait();
});

e2e('e2e: receiver without a usable message store — presence works, link says so, nothing is acked or stored', { timeout: 60000 }, async () => {
  const A = mkInstall('src'), B = mkInstall('nostore');
  B.db = path.join(TMP, 'no-such-dir', 'x.db'); // better-sqlite3 cannot create it → store unavailable on B
  await linkAdd(A, 'n');
  const mgr = startManager(A, B);
  await until(() => peersOnline(A, 'n'), 20000, 'connect');
  const peers = (await cli(A, ['peers'])).out;
  assert.match(peers, /상대가 메시지를 저장할 수 없음/);
  const r = await cli(A, ['send', `n/${B.id}`, '저장소 없는 곳으로'], { SEND_WAIT_MS: '1500' });
  assert.doesNotMatch(r.out, /✓ 전달됨/);
  assert.match(r.out, /대기열|ack/);
  const test = await cli(A, ['test', 'n'], sshEnv(B));
  assert.match(test.out, /store=unavailable/);
  assert.match(test.out, /저장\/ack 되지 않고|저장소/);
  assert.strictEqual(fs.existsSync(B.db), false);
  // the store-less side can still SEND: the other side stores and acks
  await until(async () => (await cli(B, ['peers'])).out.includes(`src/${A.id}`), 10000, 'B sees A instance');
  const rev = await cli(B, ['send', `src/${A.id}`, '저장소 없는 쪽에서 보냄']);
  assert.match(rev.out, /✓ 전달됨/);
  assert.strictEqual((await inbox(A)).some(m => m.body === '저장소 없는 쪽에서 보냄'), true);
  await mgr.stopAndWait();
});

e2e('e2e: key login missing → one clear log line (not one per retry), and the exact check command', { timeout: 60000 }, async () => {
  const A = mkInstall('keyless'), B = mkInstall('locked');
  await linkAdd(A, 'l');
  const mgr = startManager(A, B, { FAKE_SSH_MODE: 'auth-fail' });
  await wait(3000); // ~10 retries at 300ms permanent floor
  const lines = A.log.filter(l => l.includes('[link] l:'));
  assert.ok(lines.length >= 1 && lines.length <= 2, `log must not spam, got ${lines.length}: ${lines.join(' | ')}`);
  assert.match(lines[0], /키 로그인/);
  assert.match(lines[0], /ssh -o BatchMode=yes fakehost true/);
  const st = await cli(A, ['status', 'l']);
  assert.match(st.out, /키 로그인/);
  const t = await cli(A, ['test', 'l'], { FAKE_SSH_MODE: 'auth-fail', ...sshEnv(B) });
  assert.match(t.out, /✗ ssh 키 로그인이 설정되어 있지 않습니다/);
  assert.match(t.out, /ssh -o BatchMode=yes fakehost true/);
  assert.notStrictEqual(t.code, 0);
  await mgr.stopAndWait();
});

e2e('e2e: `link test` walks every step against a healthy remote; remote void missing is diagnosed', { timeout: 60000 }, async () => {
  const A = mkInstall('tester'), B = mkInstall('target');
  await linkAdd(A, 't');
  const ok = await cli(A, ['test', 't'], sshEnv(B));
  for (const n of [1, 2, 3, 4, 5]) assert.match(ok.out, new RegExp(`\\[${n}/5\\]`));
  assert.match(ok.out, /void-link .* proto=1-1 store=ok/);
  assert.match(ok.out, /상대: target/);
  assert.match(ok.out, /왕복 \d+ms/);
  assert.match(ok.out, /모든 단계 통과/);
  assert.strictEqual(ok.code, 0);
  const nov = await cli(A, ['test', 't'], sshEnv(B, { FAKE_SSH_MODE: 'no-void' }));
  assert.match(nov.out, /\[3\/5\]/);
  assert.match(nov.out, /void 를 찾을 수 없습니다/);
  assert.match(nov.out, /--remote-void/);
  assert.notStrictEqual(nov.code, 0);
});

test('cli: bad ssh targets / names / ports are rejected, nothing is saved', async () => {
  const A = mkInstall('cliA');
  for (const args of [['add', 'x', '-oProxyCommand=id'], ['add', 'x', 'h;id'], ['add', '../x', 'host'], ['add', 'x', 'host', '--port', '99999'], ['add', 'x', 'host', '--remote-void', 'a;b'], ['add', 'x']]) {
    const r = await cli(A, args);
    assert.notStrictEqual(r.code, 0, args.join(' '));
  }
  assert.match((await cli(A, ['list'])).out, /등록된 링크 없음/);
  assert.strictEqual((await cli(A, ['add', 'ok', 'user@host:2222', '--port', '2200'])).code, 0);
  assert.notStrictEqual((await cli(A, ['add', 'ok', 'other'])).code, 0, 'duplicate name');
  assert.match((await cli(A, ['help'])).out, /authorized_keys/);
});
