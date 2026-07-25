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
    { existsSync, env: { VOID_SKILLS_DIR: SKILLS_DIR }, execPath: FAKE_EXEC_PATH }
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
    { existsSync, env: { VOID_SKILLS_DIR: skillsDir }, execPath: FAKE_EXEC_PATH }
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
    { existsSync, env: {}, execPath: FAKE_EXEC_PATH }
  );
  assert.deepEqual(result, []);
});

test('resolveSkillsDir: VOID_SKILLS_DIR 오버라이드가 ~/.claude/skills 및 /mnt/c/DEV/skills 보다 우선한다', () => {
  const override = '/custom/skills-dir';
  const existsSync = allExist([override, path.join(require('os').homedir(), '.claude', 'skills'), '/mnt/c/DEV/skills']);
  const dir = resolveSkillsDir(existsSync, { VOID_SKILLS_DIR: override });
  assert.equal(dir, override);
});

test('skillsDirCandidates: VOID_SKILLS_DIR 미설정 시 ~/.claude/skills, /mnt/c/DEV/skills 순서', () => {
  const os = require('os');
  const candidates = skillsDirCandidates({});
  assert.deepEqual(candidates, [path.join(os.homedir(), '.claude', 'skills'), '/mnt/c/DEV/skills']);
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
  const servers = resolveMcpServers({ existsSync, env: { VOID_SKILLS_DIR: '/nope' }, execPath: FAKE_EXEC_PATH });
  assert.deepEqual(Object.keys(servers).sort(), ['void-context', 'void-dispatch', 'void-notify']);
});
