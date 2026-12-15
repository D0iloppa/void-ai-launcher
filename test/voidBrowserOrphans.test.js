'use strict';
// 회귀: 인증 갱신 뒤 /dev/shm/void-browser-<name>-XXXX 가 다시 생기던 문제 — shim 이 비감독 크롬을 띄우던 경로 차단,
// 암호화 뒤 dir 사용 프로세스 정리/삭제 확인, 주인 없는 런타임 dir sweep, view dir 정리.
const test = require('node:test');
const linuxTest = process.platform === 'linux' ? test : test.skip; // /proc, shebang stubs, Xvnc
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vbo-t-'));
const RUN = tmp();
process.env.VOID_BROWSER_RUN_BASE = RUN;
process.env.XDG_CONFIG_HOME = tmp();
process.env.STUB_LOG = path.join(tmp(), 'browser.log');
const FIX = path.join(__dirname, '..', 'test-fixtures', 'browser-link');
const BIN = path.join(FIX, 'stubBrowser.js');
const vb = require('../lib/voidBrowser');
const store = require('../lib/voidBrowserStore');
const link = require('../lib/voidBrowserLink');
const view = require('../lib/voidBrowserView');
const PASS = 'correct horse battery';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const left = (re = /^void-(browser|view)-/) => fs.readdirSync(RUN).filter(d => re.test(d));
const stateOf = (root, name) => JSON.parse(fs.readFileSync(path.join(root, name, 'state.json'), 'utf8'));
async function newRoot(names = ['p']) { const root = tmp(); store.lock(); store.unlock(root, PASS); for (const n of names) await vb.create(n, { root }); return root; }
const stray = (args = [], env = {}) => spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', ...args], { stdio: 'ignore', env: { ...process.env, ...env } });
const old = (dir) => { const t = new Date(Date.now() - 60000); fs.utimesSync(dir, t, t); };
function junkDir(name, withData) {
  const d = fs.mkdtempSync(path.join(RUN, `void-browser-${name}-`));
  for (const f of ['SingletonLock', 'Local State', 'Variations']) fs.writeFileSync(path.join(d, f), 'x');
  fs.mkdirSync(path.join(d, 'BrowserMetrics'));
  if (withData) { fs.mkdirSync(path.join(d, 'Default')); fs.writeFileSync(path.join(d, 'Default', 'Cookies'), 'SESSION=precious'); }
  old(d); return d;
}

linuxTest('shim: refuses (and starts nothing) unless armed, dir exists and the supervised pid is alive — incl. a call arriving after stop', async () => {
  const root = await newRoot();
  await vb.start('p', { root, bin: BIN, headless: true });
  const st = stateOf(root, 'p'); const base = tmp(); const armed = path.join(base, 'armed'); fs.writeFileSync(armed, '1');
  const shim = path.join(base, 'shim.sh'); fs.writeFileSync(shim, link.shimScript({ armed, runDir: st.runDir, pid: st.pid, exe: BIN }), { mode: 0o700 });
  const run = () => { fs.rmSync(process.env.STUB_LOG, { force: true }); const r = spawnSync(shim, ['https://x.example/'], { timeout: 5000 }); return [r.status, fs.existsSync(process.env.STUB_LOG) ? fs.readFileSync(process.env.STUB_LOG, 'utf8') : '']; };
  assert.deepEqual(run(), [0, 'open true\n']); // 정상: 살아 있는 인스턴스에 넘김
  fs.rmSync(armed); assert.equal(run()[0], 1); assert.equal(run()[1], ''); // 무효화(disarm)
  fs.writeFileSync(armed, '1');
  const runDir = st.runDir;
  await vb.stop('p', { root });
  assert.equal(fs.existsSync(runDir), false);
  assert.deepEqual(run(), [1, '']); // stop 뒤에 도착한 shim: 아무것도 실행 안 함
  assert.equal(fs.existsSync(runDir), false);
  assert.deepEqual(left(), []);
});

linuxTest('renewal: a BROWSER shim call arriving after the login CLI/browser are gone starts nothing and recreates no runtime dir', async () => {
  const root = await newRoot(['b1']);
  const base = tmp(); const configDir = path.join(base, '.claude-s1'); fs.mkdirSync(configDir, { mode: 0o700 });
  fs.writeFileSync(path.join(configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-a@x.com#1' } }), { mode: 0o600 });
  fs.rmSync(process.env.STUB_LOG, { force: true });
  process.env.STUB_MODE = 'late';
  try {
    const r = await link.renewAuth({ name: 's1', toolCommand: 'claude', configDir, browser: 'b1' }, { root, bins: { claude: path.join(FIX, 'claude') }, bin: BIN,
      io: { ask: async () => PASS, yesNo: async () => false, say: async () => {} }, timeoutMs: 15000, pollMs: 100, inUse: () => false });
    assert.equal(r.line, '갱신됨');
    await sleep(3500); // late 자식이 있었다면 1.5s 뒤에 shim 을 다시 불렀을 시점
    const opens = (fs.readFileSync(process.env.STUB_LOG, 'utf8').match(/^open /gm) || []).length;
    assert.equal(opens, 1, 'only the first handoff may reach the browser');
    assert.deepEqual(left(), []);
    assert.equal(vb.usersOf(`--user-data-dir=${RUN}`).length, 0);
  } finally { delete process.env.STUB_MODE; }
});

linuxTest('after re-encryption nothing may still use the runDir: strays are killed before archiving and the dir stays gone', async () => {
  const root = await newRoot();
  await vb.start('p', { root, bin: BIN, headless: true });
  const { runDir } = stateOf(root, 'p');
  const s1 = stray([`--user-data-dir=${runDir}`]); // 비감독 인스턴스(shim 이 띄운 것 등)
  await sleep(300);
  assert.equal(vb.usersOf(`--user-data-dir=${runDir}`).includes(s1.pid), true);
  await vb.stop('p', { root });
  await sleep(100);
  assert.equal(vb.procAlive(s1.pid), false);
  assert.equal(fs.existsSync(runDir), false);
  assert.deepEqual(left(), []);
  assert.equal(fs.existsSync(path.join(root, 'p', 'state.json')), false);
  store.wipe(store.prepare(root, 'p')); // 아카이브는 여전히 정상
});

linuxTest('dir that reappears right after the archive (late unsupervised browser) is killed + wiped within seconds, with a notice', async () => {
  const root = await newRoot();
  await vb.start('p', { root, bin: BIN, headless: true });
  const { runDir } = stateOf(root, 'p');
  const errs = []; const w = process.stderr.write; process.stderr.write = (m) => { errs.push(String(m)); return true; };
  let s1;
  try {
    await vb.stop('p', { root });
    fs.mkdirSync(runDir, { mode: 0o700 }); fs.writeFileSync(path.join(runDir, 'SingletonLock'), 'x'); // 늦게 나타난 비감독 크롬이 만든 dir
    s1 = stray([`--user-data-dir=${runDir}`]);
    await sleep(1800);
  } finally { process.stderr.write = w; }
  assert.equal(fs.existsSync(runDir), false); assert.equal(vb.procAlive(s1.pid), false);
  assert.match(errs.join(''), /다시 생겨 정리했습니다/);
});

linuxTest('sweep: orphan runtime dirs — empty shells wiped; data kept (locked) / rescued to orphan-*.vbx (unlocked); live, in-use and fresh dirs untouched', async () => {
  const root = await newRoot(['wellconn']);
  const shell = junkDir('wellconn', false), withData = junkDir('wellconn', true), noProf = junkDir('ghost', true);
  const live = junkDir('wellconn', true); fs.writeFileSync(path.join(root, 'wellconn', 'state.json'), JSON.stringify({ supervisor: process.pid, runDir: live, startedAt: new Date().toISOString() }));
  const inUse = junkDir('wellconn', true); const user = stray([`--user-data-dir=${inUse}`]);
  const fresh = fs.mkdtempSync(path.join(RUN, 'void-browser-wellconn-')); fs.mkdirSync(path.join(fresh, 'Default')); fs.writeFileSync(path.join(fresh, 'Default', 'Cookies'), 'x');
  const unrelated = fs.mkdtempSync(path.join(RUN, 'not-ours-')); old(unrelated);
  await sleep(200);
  const dirs = [shell, withData, noProf, live, inUse, fresh].map(d => path.basename(d));
  store.lock(); // 잠김
  let out = Object.fromEntries(vb.sweepRuntime({ root }));
  assert.equal(out[path.basename(shell)], 'wiped-empty'); assert.equal(fs.existsSync(shell), false);
  assert.equal(out[path.basename(withData)], 'kept-locked'); assert.equal(fs.existsSync(path.join(withData, 'Default', 'Cookies')), true); // 말 없이 지우지 않는다
  assert.match(vb.describeSweep(path.basename(withData), 'kept-locked'), /삭제하지 않고/);
  for (const d of [live, inUse, fresh, unrelated]) { assert.equal(fs.existsSync(d), true); assert.equal(path.basename(d) in out, false); }
  store.unlock(root, PASS);
  out = Object.fromEntries(vb.sweepRuntime({ root }));
  const res = out[path.basename(withData)]; assert.match(res, /^rescued:/);
  assert.equal(fs.existsSync(withData), false);
  const file = res.slice(8); assert.match(path.basename(file), /^orphan-\d+\.vbx$/);
  assert.equal(fs.readFileSync(file).includes('precious'), false); // 암호화되어 있다
  assert.equal(out[path.basename(noProf)], 'kept-no-profile'); assert.equal(fs.existsSync(noProf), true);
  assert.equal(fs.existsSync(path.join(root, 'wellconn', 'profile.vbx')), true); // 원래 아카이브는 그대로
  assert.deepEqual(dirs.length, 6);
  user.kill('SIGKILL'); for (const d of [noProf, live, inUse, fresh, unrelated]) fs.rmSync(d, { recursive: true, force: true });
});

linuxTest('sweep(): runs the runtime-dir pass too (CLI/menu path) and also reaps a stale state\'s strays', async () => {
  const root = await newRoot(['p']); const d = junkDir('p', false);
  const r = await vb.sweep({ root });
  assert.deepEqual(r.map(x => x[1]), ['wiped-empty']); assert.equal(fs.existsSync(d), false);
  // 감독 void 가 SIGKILL 로 죽은 stale state → recover 가 runDir 을 쓰는 다른 프로세스도 종료
  const repo = path.join(__dirname, '..');
  const sv = spawn(process.execPath, ['-e', `const vb=require(${JSON.stringify(repo + '/lib/voidBrowser')}),st=require(${JSON.stringify(repo + '/lib/voidBrowserStore')});
    st.unlock(${JSON.stringify(root)},${JSON.stringify(PASS)});vb.start('p',{root:${JSON.stringify(root)},bin:${JSON.stringify(BIN)},headless:true}).then(()=>console.log('UP'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => sv.stdout.on('data', (d) => /UP/.test(d) && r()));
  const st = stateOf(root, 'p'); const s1 = stray([`--user-data-dir=${st.runDir}`]); await sleep(200);
  sv.kill('SIGKILL'); await sleep(300);
  assert.equal(vb.procAlive(st.pid), true); // 크롬 고아
  assert.equal(await vb.recover('p', { root }), 're-encrypted');
  assert.equal(vb.procAlive(s1.pid), false); assert.equal(vb.procAlive(st.pid), false); assert.equal(fs.existsSync(st.runDir), false);
});

linuxTest('view dirs: a leftover process using the view dir is killed and the dir verified gone; dead-owner dirs are swept', async () => {
  const dir = fs.mkdtempSync(path.join(RUN, `void-view-${process.pid}-`));
  fs.writeFileSync(path.join(dir, 'xauth'), 'x');
  const s1 = stray([], { XAUTHORITY: path.join(dir, 'xauth') }); await sleep(300);
  view.killTree({ dir, xvnc: null, wm: null, display: null });
  assert.equal(vb.procAlive(s1.pid), false); assert.equal(fs.existsSync(dir), false);
  const dead = fs.mkdtempSync(path.join(RUN, 'void-view-4194999-')); const s2 = stray([], { XAUTHORITY: path.join(dead, 'xauth') });
  fs.writeFileSync(path.join(dead, 'pids.json'), JSON.stringify({ xvnc: null, wm: null })); await sleep(300);
  assert.equal(view.sweepOrphans(), 1);
  assert.equal(vb.procAlive(s2.pid), false); assert.equal(fs.existsSync(dead), false);
});
