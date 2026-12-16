'use strict';
// void export — 전부 임시 HOME 과 가짜 파일로만 검증한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const POSIX = process.platform !== 'win32';
const LAUNCHER = path.join(__dirname, '..', 'launcher.js');
const SECRET = 'FAKE-SECRET-TOKEN-abc123';

function setup(sessions) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vexp-'));
  const cfg = path.join(home, '.config', 'void-launcher');
  fs.mkdirSync(cfg, { recursive: true });
  const list = [];
  for (const [name, content, extra] of sessions) {
    const dir = path.join(home, `.claude-${name.replace(/[^\w가-힣]/g, '_')}`);
    fs.mkdirSync(dir, { recursive: true });
    if (content != null) fs.writeFileSync(path.join(dir, '.credentials.json'), content);
    list.push({ name, toolCommand: 'claude', configDir: dir, ...extra });
  }
  fs.writeFileSync(path.join(cfg, 'sessions.json'), JSON.stringify(list));
  return home;
}
const run = (home, args, cwd = home) => spawnSync(process.execPath, [LAUNCHER, 'export', ...args], {
  cwd, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') },
});
const pyList = (zip) => spawnSync('python3', ['-I', '-c', `
import zipfile,sys
z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
for i in z.infolist(): print(i.filename, i.flag_bits&0x800, oct(i.external_attr>>16), z.read(i.filename).hex())
`, zip], { encoding: 'utf8' });

test('여러 프로필·한글 이름·바이트 일치·0600·출력에 비밀 없음', () => {
  const bin = Buffer.from([0, 255, 10, 13, 0x7b, 0x7d]);
  const home = setup([['a', `{"t":"${SECRET}"}`], ['한글 프로필', bin], ['none', null], ['tok', null, { tokenService: 'x', tokenAlias: 'y' }]]);
  const out = path.join(home, 'o.zip');
  const r = run(home, ['--out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes(SECRET));
  assert.match(r.stdout, /none — 파일 없음/);
  assert.match(r.stdout, /tok — 연결 토큰만 사용/);
  assert.match(r.stdout, /공유하지 말고/);
  if (POSIX) assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const py = pyList(out);
  if (py.status === 0) {
    const rows = py.stdout.trim().split('\n').map(l => l.split(' '));
    assert.deepEqual(rows.map(x => x[0]), ['a/.credentials.json', '한글']); // 공백 split 이라 한글 이름은 앞부분만 비교
    assert.equal(rows[0][1], '2048');
    assert.equal(rows[0][2], '0o100600');
    assert.equal(rows[0][rows[0].length - 1], Buffer.from(`{"t":"${SECRET}"}`).toString('hex'));
    assert.equal(rows[rows.length - 1][rows[rows.length - 1].length - 1], bin.toString('hex'));
  }
  const un = spawnSync('unzip', ['-p', out, '한글 프로필/.credentials.json']);
  if (un.status === 0) assert.deepEqual(un.stdout, bin);
});

test('이름 안전 처리와 충돌 구분, 일부 프로필 지정 + 없는 프로필 건너뜀', () => {
  const { safeName } = require('../lib/voidExport');
  const u = new Set();
  assert.equal(safeName('..', u), '_');
  assert.equal(safeName('a/b\\c', u), 'a_b_c');
  assert.equal(safeName('A_B_C', u), 'A_B_C-2');
  assert.equal(safeName('con', u), '_con');
  assert.equal(safeName('x:y*', u), 'x_y_');
  const home = setup([['p1', 'one'], ['p2', 'two']]);
  const out = path.join(home, 'o.zip');
  const r = run(home, ['p1', 'ghost', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ghost — 등록되지 않은/);
  const z = fs.readFileSync(out);
  assert.ok(z.includes('p1/.credentials.json') && !z.includes('p2/'));
});

test('같은 폴더를 쓰는 프로필은 한 번만', () => {
  const home = setup([['a', 'x']]);
  const cfg = path.join(home, '.config', 'void-launcher', 'sessions.json');
  const l = JSON.parse(fs.readFileSync(cfg));
  fs.writeFileSync(cfg, JSON.stringify([...l, { ...l[0], name: 'b' }]));
  const r = run(home, ['--out', path.join(home, 'o.zip')]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /b — 같은 폴더/);
});

test('덮어쓰기 거부 / git 저장소 안 거부 / 담을 게 없으면 파일 없이 실패', () => {
  const home = setup([['a', 'x']]);
  const out = path.join(home, 'o.zip');
  fs.writeFileSync(out, 'KEEP');
  const r1 = run(home, ['--out', out]);
  assert.notEqual(r1.status, 0);
  assert.equal(fs.readFileSync(out, 'utf8'), 'KEEP');

  const repo = path.join(home, 'repo'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const r2 = run(home, ['--out', path.join(repo, 'sub', 'o.zip')]);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /git 저장소/);
  assert.ok(!fs.existsSync(path.join(repo, 'sub')));

  const empty = setup([['n', null]]);
  const r3 = run(empty, []); // 기본 위치 = 임시 HOME
  assert.notEqual(r3.status, 0);
  assert.deepEqual(fs.readdirSync(empty).filter(f => f.endsWith('.zip')), []);
});

test('기본 저장 위치와 --help', () => {
  const home = setup([['a', 'x']]);
  const r = run(home, []);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readdirSync(home).filter(f => /^void-credentials-\d{8}-\d{6}\.zip$/.test(f)).length, 1);
  assert.match(run(home, ['--help']).stdout, /프로필별 Claude 로그인 파일/);
});
