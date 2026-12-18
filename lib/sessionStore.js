'use strict';

// 공유 대화 저장소 — "프로필 = 신원(identity), 대화 = 공유" 경계를 코드 한 곳에 정의한다.
//
//   프로필 폴더(~/.claude-<이름>, 경로는 옮기지 않는다)에 남는 것 = 신원/설정:
//     .credentials.json, .claude.json(oauthAccount · 프로젝트 trust · MCP 설정 포함), settings.json 등.
//   공유 저장소(SHARED_ENTRIES)로 가는 것 = 대화/작업 이력. 각 프로필의 같은 이름 항목은 저장소를 가리키는
//   심볼릭 링크(Windows 는 junction)가 된다. Orca 의 프로필 폴더 구성과 같은 방식이다.
//
// 이 파일은 fs 만 쓴다(node-pty/dJinn 비의존) — 테스트는 임시 폴더만 쓴다. 실제 ~/.claude-* 는 `void switch migrate` 를
// 사람이 직접 칠 때만 건드린다(런치 때 자동 마이그레이션 없음).

const fs = require('fs');
const path = require('path');

// ★ 경계 상수 — 공유 저장소로 가는 항목. 프로필에 남는 항목은 PROFILE_KEEPS(문서/상태 표시용; 코드는 이 목록 밖은 건드리지 않는다).
const SHARED_ENTRIES = ['projects', 'file-history', 'plans', 'todos', 'paste-cache'];
const PROFILE_KEEPS = ['.credentials.json', '.claude.json', 'settings.json'];

const BACKUP_TAG = '.void-premigrate-';
const isWin = process.platform === 'win32';

function sharedDir() {
  return process.env.VOID_SHARED_CLAUDE_DIR || path.join(require('./storage').storageDir(), 'shared-claude');
}

// 등록된 claude 프로필(이름 + 폴더). Orca 공유 프로필(configDir 이 Orca 소유)은 건드리지 않으므로 제외 사유를 달아 돌려준다.
function listProfiles(sessions = require('./storage').getSessions()) {
  return sessions
    .filter(s => s && s.name && (s.toolCommand || 'claude') === 'claude' && s.configDir)
    .map(s => ({ name: s.name, dir: s.configDir, orca: !!(s.orca && s.orca.shared) }));
}

function lstat(p) { try { return fs.lstatSync(p); } catch { return null; } }
function realOf(p) { try { return fs.realpathSync(p); } catch { return null; } }

// 항목 하나의 상태: 'shared'(저장소 링크) | 'foreign'(다른 곳을 가리키는 링크, 예: Orca) | 'real'(실제 폴더) | 'missing' | 'other'(파일 등)
function entryState(profileDir, entry, shared = sharedDir()) {
  const p = path.join(profileDir, entry);
  const st = lstat(p);
  if (!st) return 'missing';
  if (st.isSymbolicLink()) return realOf(p) === realOf(path.join(shared, entry)) && realOf(p) ? 'shared' : 'foreign';
  return st.isDirectory() ? 'real' : 'other';
}

// 두 프로필이 같은 대화 저장소를 보는가 — 계정 전환의 전제 조건(--resume 이 같은 projects 를 읽어야 한다).
function sharesProjects(dirA, dirB) {
  const a = realOf(path.join(dirA, 'projects')), b = realOf(path.join(dirB, 'projects'));
  return !!a && a === b;
}

// ── 병합 ────────────────────────────────────────────────────
// src 안의 파일을 dst 로 합친다. 같은 경로에 내용이 다른 파일이 있으면 덮어쓰지 않고 `<이름>.conflict-<tag>` 로 둘 다 남긴다
// (.jsonl 이 아닌 이름이 되어 claude 가 세션으로 읽지 않는다). 새 파일은 하드링크(실패 시 복사+mtime 복원) — 디스크를 거의 안 쓰고 mtime 이 보존된다.
function sameBytes(a, b) {
  const sa = fs.statSync(a), sb = fs.statSync(b);
  return sa.size === sb.size && fs.readFileSync(a).equals(fs.readFileSync(b));
}
function putFile(src, dst) {
  try { fs.linkSync(src, dst); return; } catch (e) { if (e.code === 'EEXIST') throw e; }
  const st = fs.statSync(src);
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  fs.utimesSync(dst, st.atime, st.mtime);
}
function mergeDir(src, dst, tag, rep) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name), d = path.join(dst, name);
    const st = fs.lstatSync(s);
    if (st.isSymbolicLink()) { rep.skipped.push(s); continue; }
    if (st.isDirectory()) { mergeDir(s, d, tag, rep); continue; }
    if (!st.isFile()) { rep.skipped.push(s); continue; }
    if (!lstat(d)) { putFile(s, d); rep.added++; continue; }
    if (sameBytes(s, d)) { rep.same++; continue; }
    let c = `${d}.conflict-${tag}`;
    for (let i = 2; lstat(c); i++) { if (sameBytes(s, c)) { c = null; break; } c = `${d}.conflict-${tag}-${i}`; }
    if (c) { putFile(s, c); rep.conflicts.push({ file: d, kept: c }); } else rep.same++;
  }
}
const newRep = () => ({ added: 0, same: 0, conflicts: [], skipped: [] });

function makeLink(target, link) { fs.symlinkSync(path.resolve(target), link, isWin ? 'junction' : 'dir'); }
const stamp = (d = new Date()) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);

// ── 마이그레이션 ────────────────────────────────────────────
// 1) 계획 → 2) 모든 병합(파괴 없음) → 3) 원본 폴더를 `<항목>.void-premigrate-<시각>` 로 이름만 바꿔 백업 → 4) 링크.
// 병합이 하나라도 실패하면 3)·4) 전에 멈춘다. 이미 링크된 항목은 건너뛰므로 여러 번 돌려도 안전(멱등).
function plan(profiles, shared = sharedDir()) {
  const items = [];
  for (const p of profiles) {
    for (const e of SHARED_ENTRIES) {
      const state = entryState(p.dir, e, shared);
      items.push({ profile: p.name, dir: p.dir, entry: e, state, action: p.orca ? 'skip' : state === 'real' ? 'merge' : state === 'missing' ? 'link' : 'skip' });
    }
  }
  // 아무 프로필에도 없는 항목은 저장소 폴더도 링크도 만들지 않는다("있는 것만"). projects 는 항상 만든다.
  const have = new Set(items.filter(i => i.state === 'real' || i.state === 'shared').map(i => i.entry));
  have.add('projects');
  return items.map(i => (i.action === 'link' && !have.has(i.entry)) ? { ...i, action: 'skip' } : i);
}

function migrate(profiles, { shared = sharedDir(), log = () => {}, now = new Date() } = {}) {
  const items = plan(profiles, shared);
  const reps = [];
  for (const it of items.filter(i => i.action === 'merge')) {
    const rep = newRep();
    mergeDir(path.join(it.dir, it.entry), path.join(shared, it.entry), it.profile, rep);
    reps.push({ ...it, rep });
  }
  const done = [];
  for (const it of items) {
    if (it.action === 'skip') continue;
    const src = path.join(it.dir, it.entry), dst = path.join(shared, it.entry);
    fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
    let backup = null;
    if (it.action === 'merge') { backup = src + BACKUP_TAG + stamp(now); fs.renameSync(src, backup); }
    try { makeLink(dst, src); }
    catch (e) { if (backup) fs.renameSync(backup, src); throw e; } // 링크 실패 시 이 항목만 원상 복구
    done.push({ ...it, backup });
  }
  const conflicts = reps.flatMap(r => r.rep.conflicts.map(c => ({ profile: r.profile, entry: r.entry, ...c })));
  if (conflicts.length) {
    // 충돌 목록(경로만, 내용 없음)을 저장소 옆에 남긴다.
    fs.appendFileSync(path.join(shared, 'migration.log'), conflicts.map(c => `${now.toISOString()} ${c.profile}/${c.entry} 충돌: ${c.file} (다른 쪽 사본: ${c.kept})\n`).join(''), { mode: 0o600 });
  }
  log(`병합: 추가 ${reps.reduce((n, r) => n + r.rep.added, 0)} · 동일 ${reps.reduce((n, r) => n + r.rep.same, 0)} · 충돌 ${conflicts.length}`);
  return { items, done, conflicts };
}

// 되돌리기: 링크를 지우고 백업(없으면 빈 폴더)을 제자리로 돌린 뒤, 저장소에서 백업에 없는 파일(마이그레이션 이후 생긴 대화)을 채워 넣는다.
// 저장소와 백업은 지우지 않는다.
function undo(profiles, { shared = sharedDir() } = {}) {
  const out = [];
  for (const p of profiles) {
    for (const e of SHARED_ENTRIES) {
      if (entryState(p.dir, e, shared) !== 'shared') continue;
      const link = path.join(p.dir, e);
      fs.rmSync(link, { recursive: false, force: true }); // 링크만 제거 (대상은 남는다)
      const backups = fs.readdirSync(p.dir).filter(n => n.startsWith(e + BACKUP_TAG)).sort();
      if (backups.length) fs.renameSync(path.join(p.dir, backups[backups.length - 1]), link);
      else fs.mkdirSync(link, { recursive: true });
      const rep = newRep();
      mergeDir(path.join(shared, e), link, 'shared', rep);
      out.push({ profile: p.name, entry: e, restored: backups.length > 0, added: rep.added, conflicts: rep.conflicts.length });
    }
  }
  return out;
}

function status(profiles, shared = sharedDir()) {
  return profiles.map(p => ({
    name: p.name, dir: p.dir, orca: p.orca,
    entries: Object.fromEntries(SHARED_ENTRIES.map(e => [e, entryState(p.dir, e, shared)])),
    shared: !p.orca && entryState(p.dir, 'projects', shared) === 'shared',
  }));
}

module.exports = { SHARED_ENTRIES, PROFILE_KEEPS, BACKUP_TAG, sharedDir, listProfiles, entryState, sharesProjects, mergeDir, newRep, plan, migrate, undo, status };
