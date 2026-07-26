'use strict';

// 공유 MCP 동기화 — storageDir()/mcp-shared.json 하나를 단일 소스로 두고
// 일반 claude 프로파일들의 <configDir>/.claude.json 에 mcpServers 를 병합한다.
//
// 왜 프로파일마다 써 넣어야 하나:
//  - void-omni-persistent 프로파일은 런치 시 lib/void-persistent/omniMcp.js 가
//    --mcp-config 로 주입하므로 동기화가 필요 없다(항상 최신).
//  - 반면 사용자가 직접 `claude` 를 띄우는 일반 프로파일은 정적 .claude.json 이
//    유일한 경로라 파일에 기록하는 수밖에 없다.
//  - dobis 는 --strict-mcp-config 라 자기 mcp.json 만 읽는다(별도 병합).
//
// .claude.json 은 사용자의 실제 설정 파일이다. 그래서 이 모듈은
//  (1) 기본 dry-run — 호출부가 apply 를 명시해야만 쓴다,
//  (2) 쓰기 전 백업,
//  (3) mcpServers 외의 키는 절대 건드리지 않음,
//  (4) JSON 파싱 실패 시 그 프로파일은 건너뛰고 경고만
// 을 지킨다.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { readSharedMcpServers, sharedMcpPath } = require('./void-persistent/omniMcp');

// 동기화 대상에서 제외할 프로파일 — void 자체 테스트가 만들어 둔 잔여물과
// omni 프로파일(런치 시 주입되므로 불필요)이다. 이름 목록을 하드코딩하는 대신
// "실사용으로 볼 수 있는가"를 판정한다(isRealProfile 참고).
function listProfileDirs(homedir = os.homedir(), readdirSync = fs.readdirSync) {
  let entries = [];
  try {
    entries = readdirSync(homedir);
  } catch {
    return [];
  }
  return entries
    .filter((n) => n === '.claude' || n.startsWith('.claude-'))
    .map((n) => path.join(homedir, n))
    .sort();
}

// 실사용 프로파일 판정.
//
// 자동 필터는 "로그인되어 있는가" 하나만 본다 — .claude.json 이 파싱되고,
// oauthAccount 가 있으며, .credentials.json 이 실재해야 한다. 로그인도 안 된
// 껍데기(테스트가 만든 디렉토리)는 여기서 전부 걸러진다.
//
// 그 이상은 휴리스틱으로 가르지 않는다. 로그인은 됐지만 동기화 대상이 아닌
// 프로파일(예: 익명모드 잔여물, 테스트용 로그인)은 사용자가 중앙 파일의
// `_excludeProfiles` 에 이름을 적어 명시적으로 뺀다. 추측으로 남의 설정을
// 건드리는 것보다 낫다.
function isRealProfile(dir, { readFileSync = fs.readFileSync, existsSync = fs.existsSync, exclude = [] } = {}) {
  if (exclude.includes(path.basename(dir))) return { real: false, reason: '_excludeProfiles 로 제외됨' };
  let doc;
  try {
    doc = JSON.parse(readFileSync(path.join(dir, '.claude.json'), 'utf8'));
  } catch {
    return { real: false, reason: '.claude.json 없음/파싱불가' };
  }
  if (!doc || typeof doc !== 'object') return { real: false, reason: '.claude.json 형식 이상' };
  if (doc.oauthAccount === undefined) return { real: false, reason: '로그인 안 됨' };
  if (!existsSync(path.join(dir, '.credentials.json'))) return { real: false, reason: '자격증명 없음' };
  return { real: true, doc };
}

// 중앙 파일의 `_excludeProfiles` (디렉토리 이름 배열) 을 읽는다. 없으면 빈 배열.
function readExcludes({ readFileSync = fs.readFileSync, storageDirFn } = {}) {
  try {
    const doc = JSON.parse(readFileSync(sharedMcpPath(storageDirFn), 'utf8'));
    const ex = doc && doc._excludeProfiles;
    return Array.isArray(ex) ? ex.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

// 한 프로파일에 대한 병합 계획. 실제 쓰기는 하지 않는다.
function planProfile(dir, shared, deps = {}) {
  const info = isRealProfile(dir, deps);
  if (!info.real) return { dir, skip: true, reason: info.reason };
  const cur = (info.doc.mcpServers && typeof info.doc.mcpServers === 'object') ? info.doc.mcpServers : {};
  const added = [];
  const updated = [];
  for (const [name, spec] of Object.entries(shared)) {
    if (!(name in cur)) added.push(name);
    else if (JSON.stringify(cur[name]) !== JSON.stringify(spec)) updated.push(name);
  }
  return { dir, skip: false, doc: info.doc, cur, added, updated, changed: added.length + updated.length > 0 };
}

// 전체 계획 수립. apply 여부와 무관하게 항상 먼저 계산한다.
function planAll(deps = {}) {
  const shared = readSharedMcpServers(deps);
  const exclude = deps.exclude || readExcludes(deps);
  const dirs = listProfileDirs(deps.homedir, deps.readdirSync);
  return { shared, exclude, plans: dirs.map((d) => planProfile(d, shared, { ...deps, exclude })) };
}

// 계획을 실제로 반영한다. mcpServers 만 교체하고 나머지 키는 그대로 둔다.
function applyPlan(plan, shared, {
  writeFileSync = fs.writeFileSync,
  copyFileSync = fs.copyFileSync,
  now = () => new Date().toISOString().replace(/[:.]/g, '-'),
} = {}) {
  const file = path.join(plan.dir, '.claude.json');
  copyFileSync(file, `${file}.bak-${now()}`);   // 원본 보존 — 사용자의 실설정이다
  const next = { ...plan.doc, mcpServers: { ...plan.cur, ...shared } };
  writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return file;
}

module.exports = {
  sharedMcpPath,
  readSharedMcpServers,
  listProfileDirs,
  isRealProfile,
  readExcludes,
  planProfile,
  planAll,
  applyPlan,
};
