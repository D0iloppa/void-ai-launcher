'use strict';
// 브라우저↔세션 매핑 / 인증 갱신 / 에이전트 브라우저 붙이기. 가짜 CLI·가짜 크롬·temp dir 만 사용한다(실제 프로필/로그인 없음).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vbl-test-'));
const RUN = tmp();
process.env.VOID_BROWSER_RUN_BASE = RUN;
process.env.XDG_CONFIG_HOME = tmp(); // storage.js(sessions.json) 를 테스트 전용 위치로
process.env.STUB_LOG = path.join(tmp(), 'browser.log');
const FIX = path.join(__dirname, '..', 'test-fixtures', 'browser-link');
const WIN = process.platform === 'win32'; // Windows: git checks symlinks out as text and shebangs don't run → .cmd wrappers
const BIN = path.join(FIX, WIN ? 'stubBrowser.cmd' : 'stubBrowser.js');
const BINS = { claude: path.join(FIX, WIN ? 'claude.cmd' : 'claude'), codex: path.join(FIX, WIN ? 'codex.cmd' : 'codex') };
const vb = require('../lib/voidBrowser');
const store = require('../lib/voidBrowserStore');
const link = require('../lib/voidBrowserLink');
const { saveSession, getSession } = require('../lib/storage');
const PASS = 'correct horse battery';
const plainLeft = () => fs.readdirSync(RUN).filter(d => d.startsWith('void-browser-'));
const OLD = JSON.stringify({ claudeAiOauth: { accessToken: 'tok-a@x.com#1' } });

async function env({ unlocked = true } = {}) {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('b1', { root });
  const base = tmp();
  const configDir = path.join(base, '.claude-s1'); fs.mkdirSync(configDir, { mode: 0o700 });
  const credFile = path.join(configDir, '.credentials.json'); fs.writeFileSync(credFile, OLD, { mode: 0o600 });
  const session = { name: 's1', toolCommand: 'claude', configDir, browser: 'b1' };
  if (!unlocked) store.lock();
  const answers = []; const said = [];
  const io = { ask: async () => PASS, yesNo: async (q) => { answers.push(q); return io.yes; }, say: async (m) => { said.push(m); }, yes: false };
  return { root, base, configDir, credFile, session, io, answers, said };
}
const renew = (e, o = {}) => link.renewAuth(e.session, { root: e.root, io: e.io, bins: BINS, bin: BIN, timeoutMs: 15000, pollMs: 100, inUse: () => false, ...o });
// 어떤 실패에서도: 원본 byte 동일, 임시 dir/백업 없음, 평문 없음, 브라우저 종료
function assertSafe(e, r) {
  assert.equal(r.ok, false); assert.match(r.line, /^변경 없음 \(/);
  assert.equal(fs.readFileSync(e.credFile, 'utf8'), OLD);
  assert.deepEqual(fs.readdirSync(e.base).filter(d => d.startsWith('.void-auth-')), []);
  assert.deepEqual(fs.readdirSync(e.configDir).sort(), ['.credentials.json']);
  assert.deepEqual(plainLeft(), []);
}

test('mapping: stored on the session record, old records keep working, missing profile = unmapped', async () => {
  const root = tmp(); store.lock(); store.unlock(root, PASS);
  await vb.create('b1', { root });
  saveSession({ name: 'old', toolCommand: 'claude', configDir: '/x', created_at: 't' }); // 필드 없는 옛 레코드
  assert.deepEqual(link.mapping(getSession('old', 'claude'), root), { name: null, missing: false });
  const s = getSession('old', 'claude');
  link.setMapping(s, 'b1', saveSession);
  assert.equal(getSession('old', 'claude').browser, 'b1');
  assert.equal(link.mapping(getSession('old', 'claude'), root).name, 'b1');
  assert.equal(link.mappingLabel(link.mapping({ browser: 'gone' }, root)), 'gone (프로필 없음)');
  assert.equal(link.mapping({ browser: 'gone' }, root).name, null);
  assert.equal(link.mapping({ browser: '../etc' }, root).missing, true); // 잘못된 이름도 안전하게 missing
  link.setMapping(s, null, saveSession);
  assert.equal('browser' in getSession('old', 'claude'), false);
});

test('auth success (claude): fresh creds swapped in, login URL handed to the running profile, browser stopped + re-encrypted, no leftovers', async () => {
  const e = await env(); fs.rmSync(process.env.STUB_LOG, { force: true });
  const r = await renew(e);
  assert.deepEqual(r, { ok: true, line: '갱신됨' });
  assert.match(fs.readFileSync(e.credFile, 'utf8'), /tok-a@x\.com#2/);
  if (!WIN) assert.equal(fs.statSync(e.credFile).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(e.configDir).sort(), ['.credentials.json']); // 백업 제거됨
  assert.deepEqual(fs.readdirSync(e.base).filter(d => d.startsWith('.void-auth-')), []);
  assert.match(fs.readFileSync(process.env.STUB_LOG, 'utf8'), /^open true/m);
  assert.deepEqual(plainLeft(), []);
  assert.equal((await vb.status('b1', { root: e.root })).running, false);
  assert.equal(e.said.join('').includes('SECRET'), false); // URL 은 출력하지 않는다
});

test('auth success (codex) uses CODEX_HOME + auth.json', async () => {
  const e = await env(); e.session.toolCommand = 'codex';
  fs.writeFileSync(path.join(e.configDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-a@x.com#1', account_id: 'a@x.com' } }));
  fs.rmSync(e.credFile);
  const r = await renew(e);
  assert.equal(r.line, '갱신됨');
  assert.match(fs.readFileSync(path.join(e.configDir, 'auth.json'), 'utf8'), /#2/);
});

test('already-running browser is left running after renewal', async () => {
  const e = await env();
  await vb.start('b1', { root: e.root, bin: BIN });
  const r = await renew(e);
  assert.equal(r.line, '갱신됨');
  assert.equal((await vb.status('b1', { root: e.root })).running, true);
  await vb.stop('b1', { root: e.root });
});

test('failure paths all leave the original credential file byte-identical', async (t) => {
  const cases = {
    'no mapping': { mut: (e) => { delete e.session.browser; }, re: /매핑된 브라우저 없음/ },
    'profile deleted': { mut: (e) => { e.session.browser = 'gone'; }, re: /프로필 'gone' 가 없음/ },
    'agy': { mut: (e) => { e.session.toolCommand = 'agy'; }, re: /agy 는 세션별 인증/ },
    'unknown cli': { mut: (e) => { e.session.toolCommand = 'foo'; }, re: /로그인 명령이 없음/ },
    'login command fails': { mode: 'fail', re: /로그인 명령 실패/ },
    'login ok but no credential file': { mode: 'nocred', re: /새 자격증명/ },
    'timeout': { mode: 'hang', o: { timeoutMs: 500 }, re: /시간 초과/ },
    'cancel (Esc)': { mode: 'hang', o: () => { const ac = new AbortController(); setTimeout(() => ac.abort(), 400); return { signal: ac.signal }; }, re: /취소됨/ },
    'user closes the browser window': { mode: 'hang', pre: (e) => setTimeout(() => vb.stop('b1', { root: e.root }), 3000), re: /브라우저 창이 닫힘/ },
    'wrong passphrase': { locked: true, ask: async () => 'wrong passphrase!!', re: /잠금 해제 실패/ },
    'browser cannot start': { o: { bin: '/nonexistent/chrome' }, re: /브라우저 시작 불가/ },
    'browser running headless': { pre: async (e) => { await vb.start('b1', { root: e.root, bin: BIN, headless: true }); }, post: (e) => vb.stop('b1', { root: e.root }), re: /headless/ },
    'session in use, user declines': { o: { inUse: () => true }, re: /세션이 실행 중/ },
  };
  for (const [name, c] of Object.entries(cases)) {
    await t.test(name, async () => {
      const e = await env({ unlocked: !c.locked }); if (c.ask) e.io.ask = c.ask;
      process.env.STUB_MODE = c.mode || 'ok';
      try {
        if (c.mut) c.mut(e);
        if (c.pre) await c.pre(e);
        const r = await renew(e, typeof c.o === 'function' ? c.o() : c.o);
        assertSafe(e, { ...r, ...(c.post ? (await c.post(e), {}) : {}) });
        assert.match(r.line, c.re);
        assert.equal((await vb.status('b1', { root: e.root })).running, false);
      } finally { delete process.env.STUB_MODE; }
    });
  }
});

test('account mismatch: kept unless the owner confirms; same account never prompts', async () => {
  process.env.STUB_NEW_EMAIL = 'b@x.com';
  try {
    let e = await env(); e.io.yes = false;
    const r = await renew(e);
    assertSafe(e, r); assert.match(r.line, /계정이 달라/); assert.equal(e.answers.length, 1);
    e = await env(); e.io.yes = true;
    assert.equal((await renew(e)).line, '갱신됨');
    assert.match(fs.readFileSync(e.credFile, 'utf8'), /b@x\.com/);
  } finally { delete process.env.STUB_NEW_EMAIL; }
  const same = await env(); await renew(same); assert.equal(same.answers.length, 0);
});

test('attach (claude): ephemeral loopback port, 0600 temp MCP config, browser stopped + re-encrypted + config removed on cleanup', async () => {
  const e = await env();
  const meta0 = JSON.stringify(store.readMeta(e.root, 'b1'));
  const a = await link.attach('b1', 'claude', { root: e.root, io: e.io, bin: BIN });
  assert.equal(a.args[0], '--mcp-config');
  const f = a.args[1];
  if (!WIN) assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
  const url = cfg.mcpServers.browser.args.at(-1);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(cfg.mcpServers.browser.args.at(-2), '--browserUrl');
  assert.match(e.said.join(''), /로그인\(쿠키·세션\)에 접근/); // 경고 1줄
  assert.equal(e.said.join('').includes(url), false); // 포트 출력 안 함
  const st = await vb.status('b1', { root: e.root });
  assert.equal(st.running, true); assert.equal(st.headless, true); assert.equal(st.cdp, url);
  assert.equal(JSON.stringify(store.readMeta(e.root, 'b1')), meta0); // 포트/디버그가 영속되지 않음
  await a.cleanup(); await a.cleanup(); // 멱등
  assert.equal(fs.existsSync(f), false); assert.equal(fs.existsSync(path.dirname(f)), false);
  assert.equal((await vb.status('b1', { root: e.root })).running, false);
  assert.deepEqual(plainLeft(), []);
  const d = store.prepare(e.root, 'b1'); store.wipe(d); // 아카이브가 여전히 열린다
});

test('attach (codex): -c overrides, no files; agy/unknown unsupported → asks, never blocks', async () => {
  const e = await env();
  const a = await link.attach('b1', 'codex', { root: e.root, io: e.io, bin: BIN });
  assert.equal(a.args[0], '-c'); assert.match(a.args[1], WIN ? /^mcp_servers\.browser\.command="cmd"$/ : /^mcp_servers\.browser\.command="npx"$/);
  assert.match(a.args[3], /--browserUrl.*http:\/\/127\.0\.0\.1:\d+/);
  await a.cleanup();
  e.io.yes = true; assert.deepEqual(await link.attach('b1', 'agy', { root: e.root, io: e.io }), { skip: true });
  e.io.yes = false; assert.deepEqual(await link.attach('b1', 'agy', { root: e.root, io: e.io }), { abort: true });
  assert.match(e.answers.at(-1), /미지원/);
});

test('attach: browser cannot start / missing profile / wrong passphrase → asks whether to launch without', async () => {
  const e = await env(); e.io.yes = true;
  assert.deepEqual(await link.attach('b1', 'claude', { root: e.root, io: e.io, bin: '/nonexistent/chrome' }), { skip: true });
  assert.deepEqual(await link.attach('nope', 'claude', { root: e.root, io: e.io, bin: BIN }), { skip: true });
  store.lock(); e.io.ask = async () => 'wrong passphrase!!';
  assert.deepEqual(await link.attach('b1', 'claude', { root: e.root, io: e.io, bin: BIN }), { skip: true });
  assert.equal(e.answers.length, 3); assert.deepEqual(plainLeft(), []);
});

test('attach: already running → CDP-on is attached but NOT stopped; CDP-off cannot attach', async () => {
  const e = await env();
  await vb.start('b1', { root: e.root, bin: BIN }); // CDP off
  e.io.yes = false;
  assert.deepEqual(await link.attach('b1', 'claude', { root: e.root, io: e.io }), { abort: true });
  assert.match(e.answers.at(-1), /원격 디버깅이 꺼져/);
  await vb.stop('b1', { root: e.root });
  await vb.setDebug('b1', true, { root: e.root });
  await vb.start('b1', { root: e.root, bin: BIN });
  const a = await link.attach('b1', 'claude', { root: e.root, io: e.io });
  assert.match(e.said.join(''), /이미 실행 중/);
  await a.cleanup();
  assert.equal((await vb.status('b1', { root: e.root })).running, true); // 남겨 둔다
  await vb.stop('b1', { root: e.root });
});

test('attach: crash of the void process (uncaught exception) still removes the temp MCP config and stops the browser', async () => {
  const e = await env();
  const script = `
    const link = require(${JSON.stringify(path.join(__dirname, '../lib/voidBrowserLink'))});
    const store = require(${JSON.stringify(path.join(__dirname, '../lib/voidBrowserStore'))});
    const root = ${JSON.stringify(e.root)}; store.unlock(root, ${JSON.stringify(PASS)});
    (async () => {
      const a = await link.attach('b1', 'claude', { root, bin: ${JSON.stringify(BIN)}, io: { ask: async () => '', yesNo: async () => false, say: async () => {} } });
      const st = await require(${JSON.stringify(path.join(__dirname, '../lib/voidBrowser'))}).status('b1', { root });
      console.log(JSON.stringify({ cfg: a.args[1], pid: st.pid }));
      setTimeout(() => { throw new Error('boom'); }, 50);
    })();`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: process.env });
  assert.notEqual(r.status, 0);
  const { cfg, pid } = JSON.parse(r.stdout.trim().split('\n')[0]);
  assert.equal(fs.existsSync(cfg), false);
  assert.equal(vb.pidAlive(pid), false);
  assert.deepEqual(plainLeft(), []);
  assert.equal(fs.existsSync(path.join(e.root, 'b1', 'state.json')), false);
  store.lock(); store.unlock(e.root, PASS); store.wipe(store.prepare(e.root, 'b1')); // 재암호화된 아카이브 정상
});
