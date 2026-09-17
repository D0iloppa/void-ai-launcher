'use strict';

/*
 * lib/modelProxyNames.js 유닛 테스트.
 *
 * Spec: docs/model-proxy-adapter-design.md §8 (교차 관심사 소유권 — tool 이름/ID 순수 헬퍼).
 * 전부 순수 함수이므로 fake/mocking 없이 직접 입출력만 검증한다.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildToolNameMap, shortenCallId, sanitizeToolId, mcpLeafName } = require('../lib/modelProxyNames');

// ── buildToolNameMap ─────────────────────────────────────────────────────────────────────────

test('buildToolNameMap: short names under maxLen pass through unchanged', () => {
  const { forward } = buildToolNameMap(['Read', 'Write', 'Bash'], 64);
  assert.equal(forward.get('Read'), 'Read');
  assert.equal(forward.get('Write'), 'Write');
  assert.equal(forward.get('Bash'), 'Bash');
});

test('buildToolNameMap: truncation is deterministic across repeated calls', () => {
  const names = ['a'.repeat(80), 'b'.repeat(80), 'a_completely_different_tool_name_that_is_long'];
  const r1 = buildToolNameMap(names, 20);
  const r2 = buildToolNameMap(names, 20);
  assert.deepEqual([...r1.forward.entries()], [...r2.forward.entries()]);
  assert.deepEqual([...r1.reverse.entries()], [...r2.reverse.entries()]);
});

test('buildToolNameMap: mapping is stable under reordering of the input tool list', () => {
  const names = ['zeta_tool_name_is_quite_long_indeed', 'alpha_tool_name_is_quite_long_indeed', 'mid_tool'];
  const reordered = [...names].reverse();
  const r1 = buildToolNameMap(names, 20);
  const r2 = buildToolNameMap(reordered, 20);
  // compare as sorted arrays since Map insertion order may differ, but content must match
  const norm = (m) => [...m.forward.entries()].sort();
  assert.deepEqual(norm(r1), norm(r2));
});

test('buildToolNameMap: all output names are within maxLen', () => {
  const names = ['short', 'x'.repeat(200), 'y'.repeat(200), 'mcp__some_server__a_very_long_leaf_tool_name_here'];
  const { forward } = buildToolNameMap(names, 30);
  for (const [, short] of forward) {
    assert.ok(short.length <= 30, `"${short}" exceeds maxLen`);
  }
});

test('buildToolNameMap: MCP leaf name is preserved as mcp__<leaf>', () => {
  const name = 'mcp__some_server_name__actual_tool';
  const { forward } = buildToolNameMap([name], 64);
  assert.equal(forward.get(name), 'mcp__actual_tool');
});

test('mcpLeafName: extracts the leaf after the last __ for mcp__ prefixed names', () => {
  assert.equal(mcpLeafName('mcp__server__leaf'), 'mcp__leaf');
  assert.equal(mcpLeafName('mcp__a__b__leaf'), 'mcp__leaf');
  // non-mcp names are untouched
  assert.equal(mcpLeafName('Read'), 'Read');
  assert.equal(mcpLeafName('some__thing'), 'some__thing');
});

test('buildToolNameMap: MCP leaf preservation still truncates if the leaf itself is too long', () => {
  const name = `mcp__srv__${'x'.repeat(100)}`;
  const { forward } = buildToolNameMap([name], 20);
  const short = forward.get(name);
  assert.ok(short.length <= 20);
  assert.ok(short.startsWith('mcp__'));
});

test('buildToolNameMap: collisions after truncation get _1/_2 suffixes, staying within maxLen', () => {
  // two names that share the same 10-char prefix so truncation to 10 collides them
  const names = ['abcdefghij_first_tool', 'abcdefghij_second_tool', 'abcdefghij_third_tool'];
  const { forward, reverse } = buildToolNameMap(names, 10);
  const shorts = [...forward.values()];
  // all unique
  assert.equal(new Set(shorts).size, shorts.length);
  for (const s of shorts) assert.ok(s.length <= 10);
  // reverse map round-trips back to the correct originals
  for (const [orig, short] of forward) {
    assert.equal(reverse.get(short), orig);
  }
});

test('buildToolNameMap: round-trips a shortened name back to the original via the reverse map', () => {
  const names = ['tool_one', 'a_very_long_tool_name_that_will_be_truncated_for_sure', 'mcp__server__leaf_tool'];
  const { forward, reverse } = buildToolNameMap(names, 24);
  for (const original of names) {
    const short = forward.get(original);
    assert.equal(reverse.get(short), original);
  }
});

test('buildToolNameMap: tools not present in the map are simply absent (caller falls back to truncate)', () => {
  const { forward } = buildToolNameMap(['known_tool'], 64);
  assert.equal(forward.get('unknown_tool_not_declared'), undefined);
});

test('buildToolNameMap: handles empty / non-array input gracefully', () => {
  const r1 = buildToolNameMap([], 64);
  assert.equal(r1.forward.size, 0);
  const r2 = buildToolNameMap(undefined, 64);
  assert.equal(r2.forward.size, 0);
});

test('buildToolNameMap: duplicate entries in input collapse to a single mapping', () => {
  const { forward } = buildToolNameMap(['Read', 'Read', 'Read'], 64);
  assert.equal(forward.size, 1);
  assert.equal(forward.get('Read'), 'Read');
});

// ── shortenCallId ─────────────────────────────────────────────────────────────────────────────

test('shortenCallId: ids under maxLen pass through unchanged', () => {
  assert.equal(shortenCallId('toolu_123', 40), 'toolu_123');
});

test('shortenCallId: long ids get a deterministic hash suffix and stay within maxLen', () => {
  const id = 'toolu_' + 'x'.repeat(80);
  const short = shortenCallId(id, 40);
  assert.ok(short.length <= 40);
  assert.equal(short, shortenCallId(id, 40)); // deterministic
});

test('shortenCallId: different long ids produce different shortened forms', () => {
  const a = shortenCallId('toolu_' + 'a'.repeat(80), 40);
  const b = shortenCallId('toolu_' + 'b'.repeat(80), 40);
  assert.notEqual(a, b);
});

test('shortenCallId: same function applied to same input on both directions correlates', () => {
  const original = 'toolu_' + 'q'.repeat(100);
  const requestSide = shortenCallId(original, 40);
  const responseSide = shortenCallId(original, 40);
  assert.equal(requestSide, responseSide);
});

test('shortenCallId: handles null/undefined/non-string gracefully', () => {
  assert.equal(typeof shortenCallId(null, 40), 'string');
  assert.equal(typeof shortenCallId(undefined, 40), 'string');
  assert.equal(shortenCallId(12345, 40), '12345');
});

// ── sanitizeToolId ────────────────────────────────────────────────────────────────────────────

test('sanitizeToolId: leaves a safe id unchanged', () => {
  assert.equal(sanitizeToolId('toolu_ABC123-xyz'), 'toolu_ABC123-xyz');
});

test('sanitizeToolId: replaces unsafe characters with underscores', () => {
  assert.equal(sanitizeToolId('tool id with spaces!'), 'tool_id_with_spaces_');
  assert.equal(sanitizeToolId('a/b:c'), 'a_b_c');
});

test('sanitizeToolId: deterministic and pure', () => {
  const id = 'weird$$id@@here';
  assert.equal(sanitizeToolId(id), sanitizeToolId(id));
});

test('sanitizeToolId: handles null/undefined', () => {
  assert.equal(sanitizeToolId(null), '');
  assert.equal(sanitizeToolId(undefined), '');
});
