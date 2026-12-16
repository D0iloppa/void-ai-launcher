'use strict';
// void import — 임시 HOME 과 가짜 로그인 파일만 쓴다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const E = require('../lib/voidExport');
const I = require('../lib/voidImport');

const POSIX = process.platform !== 'win32';
const LAUNCHER = path.join(__dirname, '..', 'launcher.js');
const cred = (tok, exp) => Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: tok, refreshToken: 'R-' + tok, ...(exp == null ? {} : { expiresAt: exp }) } }));

function mkStore(sessions = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vimp-'));
  let list = [];
  const st = { home, platform: process.platform, sessions: () => list, save: (s) => { list = list.filter(x => x.name !== s.name).concat([s]); }, resolveDir: (t, n) => path.join(home, `.${t}-${n}`) };
  for (const [name, c, extra] of sessions) {
    const dir = path.join(home, `.claude-${name}`); fs.mkdirSync(dir, { recursive: true });
    if (c) fs.writeFileSync(path.join(dir, '.credentials.json'), c);
    list.push({ name, toolCommand: 'claude', configDir: dir, ...extra });
  }
  return st;
}
const archive = (items) => E.buildArchive(items.map(([name, data, def]) => ({ name: def ? null : name, default: !!def, file: `${def ? 'default' : name}.credentials.json`, data })));
const credOf = (st, n) => path.join(st.home, `.claude-${n}`, '.credentials.json');
const quiet = { log: () => {}, io: { confirm: async () => true } };

// 임의 필드를 가진 zip 을 직접 만든다(악성 입력 시험용).
function rawZip(entries) {
  const loc = [], cen = []; let off = 0;
  for (const e of entries) {
    const nm = Buffer.from(e.name), data = e.raw, method = e.method ?? 0;
    const crc = e.crc ?? E.crc32(e.plain ?? data), us = e.usize ?? (e.plain ?? data).length, cs = e.csize ?? data.length;
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(method, 8); l.writeUInt32LE(crc, 14); l.writeUInt32LE(cs, 18); l.writeUInt32LE(us, 22); l.writeUInt16LE(nm.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(method, 10); c.writeUInt32LE(crc, 16); c.writeUInt32LE(cs, 20); c.writeUInt32LE(us, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(off, 42);
    loc.push(l, nm, data); cen.push(c, nm); off += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(cen), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...loc, cd, e]);
}
const good = () => cred('T1', 100);
const manifest = (files) => Buffer.from(JSON.stringify({ format: 'void-credentials', version: 1, tool: 'claude', profiles: files.map(f => ({ file: f + '.credentials.json', name: f })) }));
const ent = (name, buf) => ({ name, raw: buf });

test('왕복: export → import(신규 생성, 등록, 0600, 내용 바이트 일치)', async () => {
  const A = mkStore([['work', good()]]), B = mkStore();
  const z = E.buildArchive(E.collect([], { store: A }).items);
  await I.runImport(I.parseArchive(z), { store: B, ...quiet });
  assert.deepEqual(fs.readFileSync(credOf(B, 'work')), good());
  assert.equal(B.sessions()[0].configDir, path.join(B.home, '.claude-work')); // 보낸 쪽 경로가 아니라 이 PC 기본 위치
  assert.equal(B.sessions()[0].toolCommand, 'claude');
  if (POSIX) assert.equal(fs.statSync(credOf(B, 'work')).mode & 0o777, 0o600);
});

test('갱신: 같은 이름이면 로그인 파일만 바꾸고 백업 1개(0600), 다른 파일·설정 유지', async () => {
  const B = mkStore([['work', cred('OLD', 50), { note: 'keep' }]]);
  fs.writeFileSync(path.join(B.home, '.claude-work', 'settings.json'), 'S');
  const items = I.parseArchive(archive([['work', cred('NEW', 100)]]));
  const res = await I.runImport(items, { store: B, ...quiet });
  assert.equal(res[0].status, 'updated');
  assert.deepEqual(fs.readFileSync(credOf(B, 'work')), cred('NEW', 100));
  assert.deepEqual(fs.readFileSync(credOf(B, 'work') + '.void-bak'), cred('OLD', 50));
  assert.equal(fs.readFileSync(path.join(B.home, '.claude-work', 'settings.json'), 'utf8'), 'S');
  assert.equal(B.sessions()[0].note, 'keep');
  assert.deepEqual(fs.readdirSync(path.join(B.home, '.claude-work')).sort(), ['.credentials.json', '.credentials.json.void-bak', 'settings.json']); // 임시 파일 안 남음
  if (POSIX) { assert.equal(fs.statSync(credOf(B, 'work')).mode & 0o777, 0o600); assert.equal(fs.statSync(credOf(B, 'work') + '.void-bak').mode & 0o777, 0o600); }
});

test('기존 만료가 더 늦으면 건너뜀, --force 면 덮음, 같은 내용은 건너뜀', async () => {
  const B = mkStore([['work', cred('NEWER', 900)]]);
  const items = I.parseArchive(archive([['work', cred('OLDER', 100)]]));
  let r = await I.runImport(items, { store: B, ...quiet });
  assert.equal(r[0].status, 'skipped'); assert.match(r[0].reason, /더 늦음/);
  assert.deepEqual(fs.readFileSync(credOf(B, 'work')), cred('NEWER', 900));
  r = await I.runImport(items, { store: B, force: true, ...quiet });
  assert.equal(r[0].status, 'updated');
  r = await I.runImport(items, { store: B, force: true, ...quiet });
  assert.match(r[0].reason, /이미 같은/);
});

test('기본 로그인은 --with-default 일 때만, 연결 토큰 프로필은 알림', async () => {
  const B = mkStore([['tk', cred('X', 1), { tokenService: 's', tokenAlias: 'a' }]]);
  fs.mkdirSync(path.join(B.home, '.claude')); fs.writeFileSync(path.join(B.home, '.claude', '.credentials.json'), cred('D0', 1));
  const items = I.parseArchive(archive([['tk', cred('X2', 5)], [null, cred('D1', 5), true]]));
  const lines = []; let r = await I.runImport(items, { store: B, io: quiet.io, log: m => lines.push(m) });
  assert.match(r.find(x => x.label === '(기본 로그인)').reason, /--with-default/);
  assert.ok(lines.some(l => /토큰이 있으면 실행 때 그 토큰이 .*우선/.test(l)));
  assert.deepEqual(fs.readFileSync(path.join(B.home, '.claude', '.credentials.json')), cred('D0', 1));
  r = await I.runImport(items, { store: B, withDefault: true, ...quiet });
  assert.deepEqual(fs.readFileSync(path.join(B.home, '.claude', '.credentials.json')), cred('D1', 5));
});

test('폴더 겹침/심볼릭 링크 처리', { skip: !POSIX }, async () => {
  const B = mkStore([['a', cred('A', 1)], ['b', null]]);
  B.sessions()[1].configDir = B.sessions()[0].configDir; // b 가 a 와 같은 폴더를 씀
  const r = await I.runImport(I.parseArchive(archive([['b', cred('B', 9)]])), { store: B, ...quiet });
  assert.match(r[0].reason, /같은 폴더/);
  assert.deepEqual(fs.readFileSync(credOf(B, 'a')), cred('A', 1));
  // 로그인 파일이 링크면 건드리지 않는다
  const C = mkStore([['c', null]]);
  fs.writeFileSync(path.join(C.home, 'elsewhere'), 'KEEP'); fs.symlinkSync(path.join(C.home, 'elsewhere'), credOf(C, 'c'));
  const r2 = await I.runImport(I.parseArchive(archive([['c', cred('C', 9)]])), { store: C, ...quiet });
  assert.match(r2[0].reason, /심볼릭/); assert.equal(fs.readFileSync(path.join(C.home, 'elsewhere'), 'utf8'), 'KEEP');
  // 새 프로필 자리에 링크가 있으면 쓰지 않는다
  const D = mkStore(); fs.mkdirSync(path.join(D.home, 'target')); fs.symlinkSync(path.join(D.home, 'target'), path.join(D.home, '.claude-n'));
  const r3 = await I.runImport(I.parseArchive(archive([['n', cred('N', 9)]])), { store: D, ...quiet });
  assert.match(r3[0].reason, /심볼릭/); assert.deepEqual(fs.readdirSync(path.join(D.home, 'target')), []);
});

test('확인에서 거부하면 아무것도 바뀌지 않음', async () => {
  const B = mkStore();
  const r = await I.runImport(I.parseArchive(archive([['x', good()]])), { store: B, log() {}, io: { confirm: async () => false } });
  assert.equal(r[0].status, 'declined'); assert.deepEqual(fs.readdirSync(B.home), []); assert.equal(B.sessions().length, 0);
});

test('악성 zip: 하나라도 틀리면 거부(쓰기 없음)', () => {
  const m = manifest(['a']);
  const ok = [ent('manifest.json', m), ent('a.credentials.json', good())];
  assert.doesNotThrow(() => I.parseArchive(rawZip(ok)));
  const cases = {
    '경로 탈출 ..': [ent('manifest.json', m), ent('../a.credentials.json', good())],
    '하위 경로': [ent('manifest.json', m), ent('d/a.credentials.json', good())],
    '역슬래시': [ent('manifest.json', m), ent('d\\a.credentials.json', good())],
    '중복 이름': [ent('manifest.json', m), ent('a.credentials.json', good()), ent('A.credentials.json', good())],
    'CRC 오류': [ent('manifest.json', m), { ...ent('a.credentials.json', good()), crc: 123 }],
    '크기 거짓(작게)': [ent('manifest.json', m), { ...ent('a.credentials.json', good()), usize: 5 }],
    '크기 거짓(너무 큼)': [ent('manifest.json', m), { ...ent('a.credentials.json', good()), usize: 1 << 30 }],
    '지원 안 하는 압축': [ent('manifest.json', m), { ...ent('a.credentials.json', good()), method: 12 }],
    '압축폭탄': [ent('manifest.json', m), { name: 'a.credentials.json', raw: zlib.deflateRawSync(Buffer.alloc(10 << 20)), method: 8, usize: 100, plain: Buffer.alloc(100) }],
    'manifest 없음': [ent('a.credentials.json', good())],
    'manifest 의 파일 누락': [ent('manifest.json', m)],
    'manifest 에 없는 파일': [...ok, ent('extra.txt', Buffer.from('x'))],
    'claudeAiOauth 없음': [ent('manifest.json', m), ent('a.credentials.json', Buffer.from('{"x":1}'))],
    'JSON 아님': [ent('manifest.json', m), ent('a.credentials.json', Buffer.from('nope'))],
    'claudeAiOauth 배열': [ent('manifest.json', m), ent('a.credentials.json', Buffer.from('{"claudeAiOauth":[]}'))],
    '프로필 이름 규칙': [ent('manifest.json', Buffer.from(JSON.stringify({ format: 'void-credentials', version: 1, tool: 'claude', profiles: [{ file: 'a.credentials.json', name: '../x' }] }))), ent('a.credentials.json', good())],
    '다른 형식 버전': [ent('manifest.json', Buffer.from(JSON.stringify({ format: 'void-credentials', version: 2, tool: 'claude', profiles: [] }))), ],
    '다른 도구': [ent('manifest.json', Buffer.from(JSON.stringify({ format: 'void-credentials', version: 1, tool: 'codex', profiles: [] })))],
  };
  for (const [n, es] of Object.entries(cases)) assert.throws(() => I.parseArchive(rawZip(es)), /zip 형식 오류/, n);
  assert.throws(() => I.parseArchive(Buffer.from('not a zip at all')), /zip 형식 오류/);
  assert.throws(() => I.parseArchive(Buffer.alloc(5 << 20)), /너무 큼/);
  // deflate 정상 항목은 받아들인다
  const d = good();
  assert.doesNotThrow(() => I.parseArchive(rawZip([ent('manifest.json', m), { name: 'a.credentials.json', raw: zlib.deflateRawSync(d), method: 8, plain: d }])));
});

test('CLI: 잘못된 zip 이면 아무것도 쓰지 않음 / 비대화형은 --yes 없이 거부 / --yes 로 반영, 출력에 토큰 없음', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vimpc-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  const run = (...a) => spawnSync(process.execPath, [LAUNCHER, 'import', ...a], { cwd: home, env, encoding: 'utf8', input: '' });
  const badZip = path.join(home, 'bad.zip'); fs.writeFileSync(badZip, rawZip([ent('manifest.json', manifest(['a'])), { ...ent('a.credentials.json', good()), crc: 1 }]));
  let r = run('--yes', badZip); assert.notEqual(r.status, 0); assert.match(r.stderr, /zip 형식 오류/);
  assert.deepEqual(fs.readdirSync(home).filter(f => f.startsWith('.claude')), []);
  const goodZip = path.join(home, 'good.zip'); fs.writeFileSync(goodZip, archive([['work', cred('SECRET-TOK-1', 100)]]));
  r = run(goodZip); assert.notEqual(r.status, 0); assert.match(r.stderr, /TTY/);
  assert.deepEqual(fs.readdirSync(home).filter(f => f.startsWith('.claude')), []);
  r = run('--yes', goodZip); assert.equal(r.status, 0, r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes('SECRET-TOK-1'));
  assert.deepEqual(fs.readFileSync(path.join(home, '.claude-work', '.credentials.json')), cred('SECRET-TOK-1', 100));
  assert.match(fs.readFileSync(path.join(home, '.config', 'void-launcher', 'sessions.json'), 'utf8'), /"name": "work"/);
  assert.match(run('--help').stdout, /void import/);
});
