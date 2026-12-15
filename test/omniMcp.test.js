'use strict';

/*
 * lib/void-persistent/omniMcp.js 의 buildMcpConfig/resolveMcpServers/
 * resolveSkillsDir 유닛 테스트.
 *
 * omniProfile.js 의 runOmniPersistentSession 이 이 모듈의 buildMcpConfig() 를
 * extraArgs 로 삼아 lib/runner.js 의 runTool 에 넘긴다(--mcp-config 는
 * variadic 이라 args 맨 끝에 와야 하므로 extraArgs 로만 배선 — .claude.json
 * 은 건드리지 않는다). 여기서는 실제 파일시스템을 건드리지 않고
 * existsSync/env/execPath 를 주입해 순수하게 검증한다.
 *
 * 주의: 중앙 공유 파일(storageDir()/mcp-shared.json)도 병합 대상이므로
 * readFileSync 도 반드시 주입해야 한다. 주입하지 않으면 실제 사용자 환경의
 * 파일을 읽어 테스트가 환경 의존적이 된다 — 아래 NO_SHARED 가 그 기본값이다.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { buildMcpConfig, resolveMcpServers, resolveSkillsDir, skillsDirCandidates } = require('../lib/void-persistent/omniMcp');

const FAKE_EXEC_PATH = '/usr/bin/fake-node';
const SKILLS_DIR = '/fake/skills';

function allExist(paths) {
  const set = new Set(paths);
  return (p) => set.has(p);
}

// 중앙 공유 파일이 "없는" 상태를 흉내내는 readFileSync — 기본값으로 쓴다.
const NO_SHARED = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
// 중앙 공유 파일이 주어진 JSON 을 담고 있는 상태.
const sharedWith = (doc) => () => JSON.stringify(doc);

test('resolveMcpServers: claude 프로필, 6종 전부 존재 → 6개 서버, 각 {command,args,env} 형태에 절대경로', () => {
  const skillEntries = [
    path.join(SKILLS_DIR, 'sun-sang', 'mcp-server', 'src', 'index.js'),
    path.join(SKILLS_DIR, 'ai-echo', 'mcp-server', 'src', 'index.js'),
    path.join(SKILLS_DIR, 'doil-secretary', 'mcp-server', 'src', 'index.js'),
  ];
  const voidEntries = [
    path.join(__dirname, '..', 'lib', 'voidNotifyMcp.js'),
    path.join(__dirname, '..', 'lib', 'voidContextMcp.js'),
    path.join(__dirname, '..', 'lib', 'voidDispatchMcp.js'),
  ];
  const existsSync = allExist([SKILLS_DIR, ...skillEntries, ...voidEntries]);

  const servers = resolveMcpServers({
    existsSync,
    env: { VOID_SKILLS_DIR: SKILLS_DIR },
    execPath: FAKE_EXEC_PATH,
    readFileSync: NO_SHARED,
  });

  const names = ['sun-sang', 'ai-echo', 'doil-secretary', 'void-notify', 'void-context', 'void-dispatch'];
  assert.deepEqual(Object.keys(servers).sort(), names.sort());

  for (const name of names) {
    const s = servers[name];
    assert.equal(s.command, FAKE_EXEC_PATH);
    assert.ok(Array.isArray(s.args) && s.args.length === 1);
    assert.ok(path.isAbsolute(s.args[0]), `${name} arg should be absolute: ${s.args[0]}`);
    assert.equal(typeof s.env, 'object');
  }
});

test('buildMcpConfig: codex 프로필 → 빈 extraArgs (주입 안 함)', () => {
  const existsSync = () => true; // 뭐가 있든 codex 면 무조건 빈 배열
  const result = buildMcpConfig(
    { toolCommand: 'codex' },
    { existsSync, env: { VOID_SKILLS_DIR: SKILLS_DIR }, execPath: FAKE_EXEC_PATH, readFileSync: NO_SHARED }
  );
  assert.deepEqual(result, []);
});

test('buildMcpConfig: 존재하지 않는 스킬 경로 → 그 서버만 빠지고 나머지는 남는다 (fail-open)', () => {
  // sun-sang 진입 파일만 없다고 가정 — 나머지 스킬 2개 + void-* 3개는 존재.
  const skillsDir = SKILLS_DIR;
  const sunSangEntry = path.join(skillsDir, 'sun-sang', 'mcp-server', 'src', 'index.js');
  const aiEchoEntry = path.join(skillsDir, 'ai-echo', 'mcp-server', 'src', 'index.js');
  const doilEntry = path.join(skillsDir, 'doil-secretary', 'mcp-server', 'src', 'index.js');
  const voidEntries = [
    path.join(__dirname, '..', 'lib', 'voidNotifyMcp.js'),
    path.join(__dirname, '..', 'lib', 'voidContextMcp.js'),
    path.join(__dirname, '..', 'lib', 'voidDispatchMcp.js'),
  ];
  const existsSync = allExist([skillsDir, aiEchoEntry, doilEntry, ...voidEntries]); // sunSangEntry 제외

  const result = buildMcpConfig(
    { toolCommand: 'claude' },
    { existsSync, env: { VOID_SKILLS_DIR: skillsDir }, execPath: FAKE_EXEC_PATH, readFileSync: NO_SHARED }
  );

  assert.equal(result[0], '--mcp-config');
  const parsed = JSON.parse(result[1]);
  const names = Object.keys(parsed.mcpServers);
  assert.ok(!names.includes('sun-sang'), 'sun-sang should be dropped');
  assert.deepEqual(names.sort(), ['ai-echo', 'doil-secretary', 'void-context', 'void-dispatch', 'void-notify'].sort());
});

test('buildMcpConfig: 6종 전부 없으면 --mcp-config 자체가 안 붙는다', () => {
  const existsSync = () => false; // 스킬 루트도, void-* 진입 파일도 전부 없음
  const result = buildMcpConfig(
    { toolCommand: 'claude' },
    { existsSync, env: {}, execPath: FAKE_EXEC_PATH, readFileSync: NO_SHARED }
  );
  assert.deepEqual(result, []);
});

test('resolveSkillsDir: VOID_SKILLS_DIR 오버라이드가 ~/.claude/skills 및 /DEVELOP/DOIL/skills 보다 우선한다', () => {
  const override = '/custom/skills-dir';
  const existsSync = allExist([override, path.join(require('os').homedir(), '.claude', 'skills'), '/DEVELOP/DOIL/skills']);
  const dir = resolveSkillsDir(existsSync, { VOID_SKILLS_DIR: override });
  assert.equal(dir, override);
});

test('skillsDirCandidates: VOID_SKILLS_DIR 미설정 시 ~/.claude/skills, /DEVELOP/DOIL/skills 순서', () => {
  const os = require('os');
  const candidates = skillsDirCandidates({});
  assert.deepEqual(candidates, [path.join(os.homedir(), '.claude', 'skills'), '/DEVELOP/DOIL/skills']);
});

test('resolveSkillsDir: 후보가 전부 없으면 null, 스킬 MCP 3종 전체가 빠진다', () => {
  const dir = resolveSkillsDir(() => false, { VOID_SKILLS_DIR: '/nope' });
  assert.equal(dir, null);

  const voidEntries = [
    path.join(__dirname, '..', 'lib', 'voidNotifyMcp.js'),
    path.join(__dirname, '..', 'lib', 'voidContextMcp.js'),
    path.join(__dirname, '..', 'lib', 'voidDispatchMcp.js'),
  ];
  const existsSync = allExist(voidEntries); // skillsDir 후보들은 전부 미존재
  const servers = resolveMcpServers({ existsSync, env: { VOID_SKILLS_DIR: '/nope' }, execPath: FAKE_EXEC_PATH, readFileSync: NO_SHARED });
  assert.deepEqual(Object.keys(servers).sort(), ['void-context', 'void-dispatch', 'void-notify']);
});

// ── 중앙 공유 파일(storageDir()/mcp-shared.json) 병합 ──────────────────────
const COLAB = { command: 'uvx', args: ['git+https://github.com/googlecolab/colab-mcp'], timeout: 30000 };

test('중앙 공유 파일의 서버가 6종에 더해져 함께 주입된다', () => {
  const existsSync = () => true;
  const servers = resolveMcpServers({
    existsSync, env: { VOID_SKILLS_DIR: SKILLS_DIR }, execPath: FAKE_EXEC_PATH,
    readFileSync: sharedWith({ mcpServers: { 'colab-mcp': COLAB } }),
  });
  assert.ok(Object.keys(servers).includes('colab-mcp'));
  assert.deepEqual(servers['colab-mcp'], COLAB);
  assert.equal(Object.keys(servers).length, 7);
});

test('중앙 공유 파일의 _ 접두 키(주석)는 무시된다', () => {
  const servers = resolveMcpServers({
    existsSync: () => true, env: { VOID_SKILLS_DIR: SKILLS_DIR }, execPath: FAKE_EXEC_PATH,
    readFileSync: sharedWith({ _comment: '주석', mcpServers: { _note: {}, 'colab-mcp': COLAB } }),
  });
  assert.ok(!Object.keys(servers).includes('_note'));
  assert.ok(Object.keys(servers).includes('colab-mcp'));
});

test('이름이 겹치면 중앙 공유 파일이 이긴다', () => {
  const override = { command: 'custom', args: ['x'], env: {} };
  const servers = resolveMcpServers({
    existsSync: () => true, env: { VOID_SKILLS_DIR: SKILLS_DIR }, execPath: FAKE_EXEC_PATH,
    readFileSync: sharedWith({ mcpServers: { 'sun-sang': override } }),
  });
  assert.deepEqual(servers['sun-sang'], override);
});

test('중앙 공유 파일이 깨져 있어도 기존 6종은 그대로 주입된다 (fail-open)', () => {
  const servers = resolveMcpServers({
    existsSync: () => true, env: { VOID_SKILLS_DIR: SKILLS_DIR }, execPath: FAKE_EXEC_PATH,
    readFileSync: () => '{ 이건 JSON 이 아니다',
  });
  assert.equal(Object.keys(servers).length, 6);
});

test('6종이 전무해도 중앙 공유 파일만으로 --mcp-config 가 붙는다', () => {
  const result = buildMcpConfig(
    { toolCommand: 'claude' },
    { existsSync: () => false, env: {}, execPath: FAKE_EXEC_PATH,
      readFileSync: sharedWith({ mcpServers: { 'colab-mcp': COLAB } }) }
  );
  assert.equal(result[0], '--mcp-config');
  assert.deepEqual(Object.keys(JSON.parse(result[1]).mcpServers), ['colab-mcp']);
});

test('codex 프로필은 중앙 공유 파일이 있어도 주입하지 않는다', () => {
  const result = buildMcpConfig(
    { toolCommand: 'codex' },
    { existsSync: () => true, env: { VOID_SKILLS_DIR: SKILLS_DIR }, execPath: FAKE_EXEC_PATH,
      readFileSync: sharedWith({ mcpServers: { 'colab-mcp': COLAB } }) }
  );
  assert.deepEqual(result, []);
});
