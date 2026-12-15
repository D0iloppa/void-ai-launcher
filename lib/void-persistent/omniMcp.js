'use strict';

// void-omni-persistent 프로필로 claude 를 실행할 때 스킬 백엔드 MCP 서버들을
// 자동으로 배선하기 위한 순수 헬퍼. omniProfile.js 의 runOmniPersistentSession
// 이 격리 configDir(.omni-persist-<tool>-<name>) 로 claude 를 띄우면 사용자의
// 평소 ~/.claude 에 등록된 MCP 가 전혀 안 보이므로, lib/assistant.js:446~465 가
// embodiment MCP 하나를 --mcp-config 로 배선하는 것과 같은 패턴으로 6종을
// 한 번에 배선한다.
//
// 프로필의 .claude.json 을 수정하는 방식은 쓰지 않는다 — 런치 시 extraArgs 로
// --mcp-config 인라인 JSON 문자열만 넘긴다(lib/runner.js:162 의
// `[...baseArgs, ...extraArgs]` 로 맨 끝에 붙는다 — --mcp-config 는 variadic이라
// 반드시 args 맨 끝이어야 하는 제약을 그대로 충족한다).
//
// codex 등 claude 가 아닌 toolCommand 는 --mcp-config 를 지원하지 않으므로
// 아무것도 주입하지 않는다(assistant.js:454 와 동일한 분기).
//
// 경로 해석은 절대 하드코딩하지 않는다 — void 는 전역 설치되는 CLI라
// 다른 사용자 환경에서 깨진다:
//  - void-* 3종(void-notify/void-context/void-dispatch) 은 이 repo 안의
//    lib/*Mcp.js 를 __dirname 기준 상대경로로 가리킨다. 실행 커맨드는 "node"
//    가 PATH 에 없을 수 있으므로 process.execPath 를 쓴다(assistant.js 동일).
//  - 스킬 MCP 3종(sun-sang/ai-echo/doil-secretary) 은 스킬 루트 디렉토리 후보를
//    순회해 처음 존재하는 것을 쓴다: VOID_SKILLS_DIR 환경변수 → ~/.claude/skills
//    → /mnt/c/DEV/skills.
//
// fail-open: 해석된 경로에 파일이 실제로 없으면 그 서버만 조용히 빼고 나머지를
// 주입한다(void-context 훅과 같은 철학, CLAUDE.md 참고). 6종이 전부 없으면
// --mcp-config 자체를 붙이지 않는다(빈 mcpServers 를 넘기지 않는다).

const path = require('path');
const os = require('os');

// 모든 claude 프로파일(일반/omni/dobis)이 공유하는 MCP 정의의 단일 소스.
// storageDir() 아래에 두므로 repo 재클론/전역 재설치와 무관하게 보존된다.
// `_` 로 시작하는 키(_comment 등)는 주석 취급해 무시한다.
const SHARED_MCP_FILE = 'mcp-shared.json';

function sharedMcpPath(storageDirFn) {
  const dirFn = storageDirFn || require('../storage').storageDir;
  return path.join(dirFn(), SHARED_MCP_FILE);
}

// 중앙 파일에서 mcpServers 를 읽는다. 파일 없음/JSON 깨짐/형식 이상은 전부
// 빈 객체로 처리한다(fail-open) — 중앙 파일 문제로 런치가 막히면 안 된다.
function readSharedMcpServers({ readFileSync = require('fs').readFileSync, storageDirFn } = {}) {
  let raw;
  try {
    raw = readFileSync(sharedMcpPath(storageDirFn), 'utf8');
  } catch {
    return {};
  }
  try {
    const doc = JSON.parse(raw);
    const servers = doc && doc.mcpServers;
    if (!servers || typeof servers !== 'object') return {};
    const out = {};
    for (const [name, spec] of Object.entries(servers)) {
      if (name.startsWith('_')) continue;   // 주석 키
      if (spec && typeof spec === 'object') out[name] = spec;
    }
    return out;
  } catch {
    return {};
  }
}

// 스킬 루트 디렉토리 후보 — 순서대로 시도해 처음 존재하는(fileExists 기준이
// 아니라 디렉토리 자체가 존재하는) 곳을 쓴다. VOID_SKILLS_DIR 이 설정돼 있으면
// 최우선.
function skillsDirCandidates(env) {
  const e = env || process.env;
  return [
    e.VOID_SKILLS_DIR,
    path.join(os.homedir(), '.claude', 'skills'),
    '/DEVELOP/DOIL/skills',
  ].filter(Boolean);
}

// 스킬 루트 후보들 중 실제로 존재하는 첫 번째 디렉토리를 고른다. 후보가 전부
// 없으면 null — 호출부는 이를 "스킬 MCP 3종 전부 해석 불가"로 처리한다.
function resolveSkillsDir(existsSync, env) {
  for (const dir of skillsDirCandidates(env)) {
    try {
      if (existsSync(dir)) return dir;
    } catch {}
  }
  return null;
}

// 6종 MCP 서버 스펙 정의. entry(skillsDir) 는 그 서버의 진입 스크립트 절대
// 경로를 계산해 반환한다(스킬 루트가 없으면 null 을 반환해도 안전 — 아래
// buildMcpConfig 가 존재 여부로 다시 필터링한다).
function serverSpecs() {
  return [
    {
      name: 'sun-sang',
      entry: (skillsDir) => skillsDir && path.join(skillsDir, 'sun-sang', 'mcp-server', 'src', 'index.js'),
    },
    {
      name: 'ai-echo',
      entry: (skillsDir) => skillsDir && path.join(skillsDir, 'ai-echo', 'mcp-server', 'src', 'index.js'),
    },
    {
      name: 'doil-secretary',
      entry: (skillsDir) => skillsDir && path.join(skillsDir, 'doil-secretary', 'mcp-server', 'src', 'index.js'),
    },
    {
      name: 'void-notify',
      entry: () => path.join(__dirname, '..', 'voidNotifyMcp.js'),
    },
    {
      name: 'void-context',
      entry: () => path.join(__dirname, '..', 'voidContextMcp.js'),
    },
    {
      name: 'void-dispatch',
      entry: () => path.join(__dirname, '..', 'voidDispatchMcp.js'),
    },
  ];
}

// 6종 서버 스펙을 실제로 존재하는 것만 걸러 { name -> { command, args, env } }
// 형태로 만든다. 순수 함수로 만들기 위해 existsSync/env/execPath 를 전부
// 주입 가능한 seam 으로 받는다(테스트에서 임시 디렉토리를 실제로 만들어 쓰는
// 대신, 존재 여부 판단 함수 자체를 갈아끼울 수 있게).
function resolveMcpServers({ existsSync = require('fs').existsSync, env = process.env, execPath = process.execPath,
                            readFileSync, storageDirFn } = {}) {
  const skillsDir = resolveSkillsDir(existsSync, env);
  const servers = {};
  for (const spec of serverSpecs()) {
    const entryPath = spec.entry(skillsDir);
    if (!entryPath) continue; // 스킬 루트 자체가 없음
    let exists = false;
    try {
      exists = existsSync(entryPath);
    } catch {
      exists = false;
    }
    if (!exists) continue; // fail-open — 이 서버만 조용히 뺀다
    servers[spec.name] = {
      command: execPath,
      args: [entryPath],
      env: {},
    };
  }
  // 중앙 파일(mcp-shared.json)의 서버를 덧붙인다. 이름이 겹치면 중앙 파일이
  // 이긴다 — 사용자가 의도적으로 덮어쓴 것으로 본다.
  return { ...servers, ...readSharedMcpServers({ readFileSync, storageDirFn }) };
}

// omniProfile.js 의 runOmniPersistentSession 에서 그대로 쓸 진입점 —
// profile.toolCommand 가 claude 가 아니면 빈 배열(주입 없음). claude 인데
// 해석된 서버가 하나도 없으면 --mcp-config 자체를 붙이지 않는다.
function buildMcpConfig(profile, deps) {
  const command = String((profile && profile.toolCommand) || '').toLowerCase();
  if (command !== 'claude') return [];

  const mcpServers = resolveMcpServers(deps);
  if (Object.keys(mcpServers).length === 0) return [];

  return ['--mcp-config', JSON.stringify({ mcpServers })];
}

module.exports = {
  SHARED_MCP_FILE,
  sharedMcpPath,
  readSharedMcpServers,
  skillsDirCandidates,
  resolveSkillsDir,
  resolveMcpServers,
  buildMcpConfig,
};
