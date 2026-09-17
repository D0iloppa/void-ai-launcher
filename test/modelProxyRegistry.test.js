'use strict';

/*
 * lib/modelProxyRegistry.js 유닛 테스트.
 *
 * Spec: docs/model-proxy-adapter-design.md §3, §6, §9, §10(A/B/F 관련 항목).
 * 네트워크/파일시스템 없음 — 전부 순수 함수 + in-memory 어댑터 객체.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createRegistry,
  resolve,
  effortFromBody,
  clampEffort,
  advertisedRows,
  EFFORT_SCALE,
} = require('../lib/modelProxyRegistry');

function baseEntry(overrides = {}) {
  return {
    id: 'fake-model-1',
    adapterId: 'fake',
    providerModel: 'fake-upstream-slug',
    displayName: 'Fake Model 1',
    description: 'A fake model for tests.',
    behavesAs: 'claude-opus-4-1-20250805',
    contextWindow: 200000,
    maxOutputTokens: 8192,
    supportsImages: false,
    efforts: ['low', 'high'],
    defaultEffort: 'low',
    aliases: ['fake-1'],
    ...overrides,
  };
}

function makeAdapter(entries, id = 'fake') {
  return { id, models: () => entries, run: async function* () {} };
}

test('registers a valid adapter and resolves canonical id + alias', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const r1 = resolve(registry, 'fake-model-1');
  assert.equal(r1.entry.id, 'fake-model-1');
  const r2 = resolve(registry, 'fake-1');
  assert.equal(r2.entry.id, 'fake-model-1');
});

test('lookup is case-insensitive and trims whitespace', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const r = resolve(registry, '  FAKE-Model-1  ');
  assert.ok(r);
  assert.equal(r.entry.id, 'fake-model-1');
  // requested preserves the ORIGINAL string exactly, including case/whitespace-trim behavior
  assert.equal(r.requested, '  FAKE-Model-1  ');
});

test('empty / non-string requested resolves to null', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  assert.equal(resolve(registry, ''), null);
  assert.equal(resolve(registry, '   '), null);
  assert.equal(resolve(registry, undefined), null);
  assert.equal(resolve(registry, null), null);
});

test('an unrecognized (e.g. Claude) model name resolves to null — the fail-safe', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const r = resolve(registry, 'claude-opus-4-1-20250805');
  assert.equal(r, null);
  const r2 = resolve(registry, 'claude-sonnet-4-5-20250929');
  assert.equal(r2, null);
});

test('[<n>m] context-window suffix is stripped generally, not just [1m]/[2m]', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  for (const suffix of ['[1m]', '[2m]', '[7m]', '[123m]']) {
    const r = resolve(registry, `fake-model-1${suffix}`);
    assert.ok(r, `expected fake-model-1${suffix} to resolve`);
    assert.equal(r.entry.id, 'fake-model-1');
    assert.equal(r.requested, `fake-model-1${suffix}`); // original preserved verbatim
  }
});

test('<adapterId>/ prefix is tolerated on lookup', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const r = resolve(registry, 'fake/fake-model-1');
  assert.ok(r);
  assert.equal(r.entry.id, 'fake-model-1');
});

test('unregistered adapter prefix is not stripped and fails to resolve', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const r = resolve(registry, 'notregistered/fake-model-1');
  assert.equal(r, null);
});

test('colon effort form resolves and sets effort (clamped to entry.efforts)', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const r = resolve(registry, 'fake-model-1:high');
  assert.ok(r);
  assert.equal(r.entry.id, 'fake-model-1');
  assert.equal(r.effort, 'high');
});

test('combination: adapter prefix + alias + colon effort + [Nm] suffix all resolve together', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const r = resolve(registry, 'fake/fake-1:high[1m]');
  assert.ok(r);
  assert.equal(r.entry.id, 'fake-model-1');
  assert.equal(r.effort, 'high');
  assert.equal(r.requested, 'fake/fake-1:high[1m]');
});

test('bare effort suffix (hyphen form) is rejected — not treated as colon form', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const r = resolve(registry, 'fake-model-1-high');
  assert.equal(r, null);
});

test('colon lookup falls back to whole-string key if name-before-colon does not resolve', () => {
  // an id that itself legitimately contains a colon
  const entryWithColon = baseEntry({ id: 'fake:weird', adapterId: 'fake', aliases: [] });
  const registry = createRegistry({ adapters: [makeAdapter([entryWithColon])] });
  const r = resolve(registry, 'fake:weird');
  assert.ok(r);
  assert.equal(r.entry.id, 'fake:weird');
});

test('effortFromBody: output_config.effort takes top priority', () => {
  const body = { output_config: { effort: 'high' }, thinking: { type: 'enabled', budget_tokens: 1000 } };
  assert.equal(effortFromBody(body), 'high');
});

test('effortFromBody: thinking budget_tokens buckets', () => {
  assert.equal(effortFromBody({ thinking: { type: 'enabled', budget_tokens: 100 } }), 'low');
  assert.equal(effortFromBody({ thinking: { type: 'enabled', budget_tokens: 4096 } }), 'low');
  assert.equal(effortFromBody({ thinking: { type: 'enabled', budget_tokens: 4097 } }), 'medium');
  assert.equal(effortFromBody({ thinking: { type: 'enabled', budget_tokens: 16384 } }), 'medium');
  assert.equal(effortFromBody({ thinking: { type: 'enabled', budget_tokens: 16385 } }), 'high');
  assert.equal(effortFromBody({ thinking: { type: 'enabled', budget_tokens: 32768 } }), 'high');
  assert.equal(effortFromBody({ thinking: { type: 'enabled', budget_tokens: 999999 } }), 'xhigh');
});

test('effortFromBody: thinking type auto/adaptive -> max tier, disabled -> lowest tier', () => {
  assert.equal(effortFromBody({ thinking: { type: 'auto' } }), EFFORT_SCALE[EFFORT_SCALE.length - 1]);
  assert.equal(effortFromBody({ thinking: { type: 'adaptive' } }), EFFORT_SCALE[EFFORT_SCALE.length - 1]);
  assert.equal(effortFromBody({ thinking: { type: 'disabled' } }), EFFORT_SCALE[0]);
});

test('effortFromBody: no body / no relevant fields -> empty string', () => {
  assert.equal(effortFromBody(undefined), '');
  assert.equal(effortFromBody({}), '');
  assert.equal(effortFromBody({ thinking: {} }), '');
});

test('clampEffort clamps downward to the highest supported value <= requested', () => {
  assert.equal(clampEffort('xhigh', ['low', 'high'], 'low'), 'high');
  assert.equal(clampEffort('max', ['low', 'medium', 'high'], 'low'), 'high');
  assert.equal(clampEffort('medium', ['low', 'high'], 'low'), 'low');
});

test('clampEffort clamps INTO RANGE when requested is below the lowest supported value — the lowest supported value, not defaultEffort', () => {
  // These two happen to have defaultEffort === the lowest supported value, so they don't
  // distinguish the fix from the old (buggy) behavior by themselves — kept for coverage of the
  // boundary itself, but see the dedicated regression test below for the defect this catches.
  assert.equal(clampEffort('none', ['medium', 'high'], 'medium'), 'medium');
  assert.equal(clampEffort('minimal', ['low', 'high'], 'low'), 'low');
});

test('clampEffort never clamps upward', () => {
  // requested is lower than everything supported -> clamps to the lowest supported value, never
  // raised all the way to defaultEffort if defaultEffort happens to be higher.
  const result = clampEffort('none', ['high', 'xhigh'], 'high');
  assert.equal(result, 'high');
  assert.notEqual(result, 'xhigh');
});

test('clampEffort: empty efforts list always yields empty string', () => {
  assert.equal(clampEffort('high', [], 'anything'), '');
});

// ── regression: clamping into range from BELOW must yield the lowest supported value, never
// defaultEffort, when defaultEffort differs from the lowest supported value (§3 fix — the
// original code conflated "no match below" with "use defaultEffort", which meant a request for
// LESS effort could silently become MORE than the lowest the model actually supports). ────────

test('regression: requesting below the supported range clamps to the LOWEST supported value, not defaultEffort, when they differ', () => {
  // efforts: [low, medium, high], defaultEffort: medium (NOT the lowest). Requesting 'minimal' or
  // 'none' must degrade to the lowest available ('low'), never jump up to the default ('medium').
  assert.equal(clampEffort('minimal', ['low', 'medium', 'high'], 'medium'), 'low');
  assert.equal(clampEffort('none', ['low', 'medium', 'high'], 'medium'), 'low');
});

test('clampEffort: requested is unrecognized/absent -> defaultEffort is the correct (only) fallback', () => {
  assert.equal(clampEffort(undefined, ['low', 'medium', 'high'], 'medium'), 'medium');
  assert.equal(clampEffort('', ['low', 'medium', 'high'], 'medium'), 'medium');
  assert.equal(clampEffort('not-a-real-effort', ['low', 'medium', 'high'], 'medium'), 'medium');
});

test('clampEffort: exact match within range returns itself regardless of defaultEffort', () => {
  assert.equal(clampEffort('medium', ['low', 'medium', 'high'], 'high'), 'medium');
});

test('effort resolution via resolve() matches direct effortFromBody+clampEffort — computed in exactly one place', () => {
  const entry = baseEntry({ efforts: ['low', 'medium', 'high'], defaultEffort: 'low' });
  const registry = createRegistry({ adapters: [makeAdapter([entry])] });
  const body = { thinking: { type: 'enabled', budget_tokens: 999999 } }; // -> xhigh, clamps to high
  const r = resolve(registry, 'fake-model-1', body);
  const expectedEffort = clampEffort(effortFromBody(body), entry.efforts, entry.defaultEffort);
  assert.equal(r.effort, expectedEffort);
  assert.equal(r.effort, 'high');

  // colon form should override body-derived effort, but still route through the same clamp
  const r2 = resolve(registry, 'fake-model-1:medium', body);
  assert.equal(r2.effort, 'medium');
});

test('effort resolution priority: colon > effortFromBody > defaultEffort', () => {
  const entry = baseEntry({ efforts: ['low', 'medium', 'high'], defaultEffort: 'low' });
  const registry = createRegistry({ adapters: [makeAdapter([entry])] });

  // no colon, no body -> defaultEffort
  assert.equal(resolve(registry, 'fake-model-1').effort, 'low');

  // no colon, body present -> effortFromBody wins
  const body = { output_config: { effort: 'medium' } };
  assert.equal(resolve(registry, 'fake-model-1', body).effort, 'medium');

  // colon present -> colon wins over body
  const r = resolve(registry, 'fake-model-1:high', body);
  assert.equal(r.effort, 'high');
});

test('efforts empty -> resolved effort is always empty string regardless of body/colon', () => {
  const entry = baseEntry({ efforts: [], defaultEffort: '' });
  const registry = createRegistry({ adapters: [makeAdapter([entry])] });
  const r = resolve(registry, 'fake-model-1', { output_config: { effort: 'high' } });
  assert.equal(r.effort, '');
});

// ── registration validation (§6, §10-F #24) ─────────────────────────────────────────────────

test('duplicate id across two adapters throws at registration', () => {
  const e1 = baseEntry({ id: 'dup', adapterId: 'a1', aliases: [] });
  const e2 = baseEntry({ id: 'dup', adapterId: 'a2', aliases: [] });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e1], 'a1'), makeAdapter([e2], 'a2')] }));
});

test('duplicate alias colliding with another entry\'s id throws at registration', () => {
  const e1 = baseEntry({ id: 'model-a', adapterId: 'a1', aliases: ['shared'] });
  const e2 = baseEntry({ id: 'shared', adapterId: 'a1', aliases: [] });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e1, e2], 'a1')] }));
});

test('duplicate alias across two entries throws at registration', () => {
  const e1 = baseEntry({ id: 'model-a', adapterId: 'a1', aliases: ['x'] });
  const e2 = baseEntry({ id: 'model-b', adapterId: 'a1', aliases: ['x'] });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e1, e2], 'a1')] }));
});

test('missing behavesAs throws at registration', () => {
  const e = baseEntry({ behavesAs: '' });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e])] }));
});

test('missing description throws at registration', () => {
  const e = baseEntry({ description: '' });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e])] }));
});

test('missing description entirely (undefined) throws at registration', () => {
  const e = baseEntry();
  delete e.description;
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e])] }));
});

test('effort outside the global scale throws at registration', () => {
  const e = baseEntry({ efforts: ['low', 'ultra-high'], defaultEffort: 'low' });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e])] }));
});

test('defaultEffort not in efforts list throws at registration', () => {
  const e = baseEntry({ efforts: ['low', 'high'], defaultEffort: 'medium' });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e])] }));
});

test('adapterId mismatch between entry and its declaring adapter throws at registration', () => {
  const e = baseEntry({ adapterId: 'other' });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([e], 'fake')] }));
});

test('a bad entry fails loudly at registration time, not at request/resolve time', () => {
  const bad = baseEntry({ contextWindow: undefined });
  assert.throws(() => createRegistry({ adapters: [makeAdapter([bad])] }));
});

// ── advertisedRows / round-trip invariant (§9) ──────────────────────────────────────────────

test('advertisedRows derives both picker row shapes\' required fields', () => {
  const entry = baseEntry();
  const registry = createRegistry({ adapters: [makeAdapter([entry])] });
  const rows = advertisedRows(registry);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.id, entry.id);
  assert.equal(row.displayName, entry.displayName);
  assert.equal(row.description, entry.description);
  assert.equal(row.behavesAs, entry.behavesAs);
  assert.equal(row.contextWindow, entry.contextWindow);
  assert.equal(row.maxOutputTokens, entry.maxOutputTokens);
});

test('advertisedRows round-trip invariant: every advertised row resolves (effort variants off)', () => {
  const entries = [
    baseEntry({ id: 'm1', adapterId: 'fake', aliases: ['m1-alias'] }),
    baseEntry({ id: 'm2', adapterId: 'fake', aliases: [], efforts: [], defaultEffort: '' }),
  ];
  const registry = createRegistry({ adapters: [makeAdapter(entries)] });
  const rows = advertisedRows(registry);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.notEqual(resolve(registry, row.id), null, `row.id "${row.id}" failed to resolve`);
  }
});

test('advertisedRows round-trip invariant holds with effort variants on', () => {
  const entry = baseEntry({ id: 'm1', adapterId: 'fake', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' });
  const registry = createRegistry({ adapters: [makeAdapter([entry])] });
  const rows = advertisedRows(registry, { includeEffortVariants: true });
  // base row + medium + high (default 'low' excluded as redundant)
  assert.equal(rows.length, 3);
  const ids = rows.map((r) => r.id).sort();
  assert.deepEqual(ids, ['m1', 'm1:high', 'm1:medium']);
  for (const row of rows) {
    assert.notEqual(resolve(registry, row.id), null, `row.id "${row.id}" failed to resolve`);
  }
});

test('advertisedRows never advertises the <adapterId>/ prefix form', () => {
  const entry = baseEntry();
  const registry = createRegistry({ adapters: [makeAdapter([entry])] });
  const rows = advertisedRows(registry);
  for (const row of rows) {
    assert.ok(!row.id.includes('/'), `advertised row id "${row.id}" should not include adapter prefix`);
  }
});

test('advertisedRows preserves declaration order across adapters as advertising order', () => {
  const e1 = baseEntry({ id: 'first', adapterId: 'a1', aliases: [] });
  const e2 = baseEntry({ id: 'second', adapterId: 'a2', aliases: [] });
  const registry = createRegistry({ adapters: [makeAdapter([e1], 'a1'), makeAdapter([e2], 'a2')] });
  const rows = advertisedRows(registry);
  assert.deepEqual(rows.map((r) => r.id), ['first', 'second']);
});

test('resolve() returns exactly a binary outcome: entry found or null, never an error object', () => {
  const registry = createRegistry({ adapters: [makeAdapter([baseEntry()])] });
  const found = resolve(registry, 'fake-model-1');
  const notFound = resolve(registry, 'totally-unknown-model');
  assert.ok(found && typeof found === 'object' && 'entry' in found);
  assert.equal(notFound, null);
});

test('registry with no adapters resolves everything to null', () => {
  const registry = createRegistry({ adapters: [] });
  assert.equal(resolve(registry, 'anything'), null);
});
