'use strict';
// 공유 대화 저장소 마이그레이션 — 임시 폴더만 쓴다. 실제 ~/.claude* 는 열지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../lib/sessionStore');

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'void-store-'));
const w = (f, c, mtime) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); if (mtime) fs.utimesSync(f, mtime, mtime); };
const prof = (root, name) => ({ name, dir: path.join(root, '.claude-' + name), orca: false });

function fixture() {
  const root = mk(), shared = path.join(root, 'shared');
  const a = prof(root, 'a'), b = prof(root, 'b');
  const old = new Date('2026-01-02T03:04:05Z');
  w(path.join(a.dir, 'projects/-x/s1.jsonl'), 'A1', old);
  w(path.join(a.dir, 'projects/-x/same.jsonl'), 'SAME');
  w(path.join(a.dir, 'projects/-x/diff.jsonl'), 'FROM-A');
  w(path.join(b.dir, 'projects/-x/s2.jsonl'), 'B2');
  w(path.join(b.dir, 'projects/-x/same.jsonl'), 'SAME');
  w(path.join(b.dir, 'projects/-x/diff.jsonl'), 'FROM-B');
  w(path.join(a.dir, 'file-history/h1'), 'H');
  w(path.join(a.dir, '.credentials.json'), 'SECRET'); // 신원 파일은 건드리지 않아야 한다
  return { root, shared, a, b, old };
}

test('migrate: 병합 + 링크, 충돌은 둘 다 보존, 신원 파일 불변, mtime 보존', () => {
  const { shared, a, b, old } = fixture();
  const r = S.migrate([a, b], { shared });
  const p = path.join(shared, 'projects/-x');
  assert.equal(fs.readFileSync(path.join(p, 's1.jsonl'), 'utf8'), 'A1');
  assert.equal(fs.readFileSync(path.join(p, 's2.jsonl'), 'utf8'), 'B2');
  assert.equal(fs.readFileSync(path.join(p, 'same.jsonl'), 'utf8'), 'SAME');
  assert.equal(fs.readFileSync(path.join(p, 'diff.jsonl'), 'utf8'), 'FROM-A'); // 먼저 합친 쪽이 원본 자리
  assert.equal(fs.readFileSync(path.join(p, 'diff.jsonl.conflict-b'), 'utf8'), 'FROM-B');
  assert.equal(r.conflicts.length, 1);
  assert.ok(fs.readFileSync(path.join(shared, 'migration.log'), 'utf8').includes('diff.jsonl'));
  assert.equal(fs.statSync(path.join(p, 's1.jsonl')).mtimeMs, old.getTime());
  for (const x of [a, b]) {
    assert.ok(fs.lstatSync(path.join(x.dir, 'projects')).isSymbolicLink());
    assert.equal(S.entryState(x.dir, 'projects', shared), 'shared');
  }
  assert.equal(fs.readFileSync(path.join(a.dir, '.credentials.json'), 'utf8'), 'SECRET');
  assert.ok(S.sharesProjects(a.dir, b.dir));
  // 백업 폴더가 남는다
  assert.ok(fs.readdirSync(a.dir).some(n => n.startsWith('projects' + S.BACKUP_TAG)));
  // 링크 너머로 읽힌다
  assert.equal(fs.readFileSync(path.join(a.dir, 'projects/-x/s2.jsonl'), 'utf8'), 'B2');
});

test('migrate: 멱등 — 두 번째 실행은 아무것도 바꾸지 않는다', () => {
  const { shared, a, b } = fixture();
  S.migrate([a, b], { shared });
  const before = fs.readdirSync(a.dir).sort();
  const r = S.migrate([a, b], { shared });
  assert.equal(r.done.length, 0);
  assert.equal(r.conflicts.length, 0);
  assert.deepEqual(fs.readdirSync(a.dir).sort(), before);
});

test('migrate: 없는 항목은 만들지 않고(projects 제외), 다른 곳을 가리키는 링크(Orca 등)는 건드리지 않는다', () => {
  const root = mk(), shared = path.join(root, 'shared');
  const a = prof(root, 'a'), o = prof(root, 'o');
  fs.mkdirSync(a.dir, { recursive: true });
  const elsewhere = path.join(root, 'orca-shared-projects');
  w(path.join(elsewhere, 'k.jsonl'), 'ORCA');
  fs.mkdirSync(o.dir, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(o.dir, 'projects'), 'dir');
  S.migrate([a, o], { shared });
  assert.ok(fs.lstatSync(path.join(a.dir, 'projects')).isSymbolicLink()); // 빈 프로필도 projects 는 링크
  assert.ok(!fs.existsSync(path.join(a.dir, 'plans')));                    // 어느 프로필에도 없던 항목은 그대로 없음
  assert.equal(fs.realpathSync(path.join(o.dir, 'projects')), fs.realpathSync(elsewhere));
  assert.equal(S.entryState(o.dir, 'projects', shared), 'foreign');
  assert.ok(!S.sharesProjects(a.dir, o.dir));
});

test('migrate: Orca 공유 프로필(orca:true)은 통째로 건너뛴다', () => {
  const { shared, a } = fixture();
  const o = { name: 'o', dir: path.join(path.dirname(a.dir), '.claude-o'), orca: true };
  w(path.join(o.dir, 'projects/-y/z.jsonl'), 'Z');
  S.migrate([a, o], { shared });
  assert.ok(!fs.lstatSync(path.join(o.dir, 'projects')).isSymbolicLink());
});

test('undo: 백업을 복원하고 이후 생긴 대화를 채우며, 저장소는 지우지 않는다', () => {
  const { shared, a, b } = fixture();
  S.migrate([a, b], { shared });
  w(path.join(shared, 'projects/-x/after.jsonl'), 'NEW'); // 마이그레이션 뒤 생긴 대화
  const r = S.undo([a, b], { shared });
  assert.ok(r.length >= 3);
  for (const x of [a, b]) {
    assert.ok(!fs.lstatSync(path.join(x.dir, 'projects')).isSymbolicLink());
    assert.equal(fs.readFileSync(path.join(x.dir, 'projects/-x/after.jsonl'), 'utf8'), 'NEW');
  }
  assert.equal(fs.readFileSync(path.join(a.dir, 'projects/-x/diff.jsonl'), 'utf8'), 'FROM-A');
  assert.equal(fs.readFileSync(path.join(b.dir, 'projects/-x/diff.jsonl'), 'utf8'), 'FROM-B'); // 자기 원본이 그대로
  assert.ok(fs.existsSync(path.join(shared, 'projects/-x/s1.jsonl')));
  assert.equal(S.entryState(a.dir, 'projects', shared), 'real');
});
