'use strict';

/*
 * lib/modelProxyAdapterFake.js 유닛 테스트 — the fake adapter is test-only, not registered by
 * default anywhere (§14 item 6); these tests just confirm its shape and scripted behaviors are
 * exactly what test/modelProxyRoute.test.js relies on.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const fakeAdapter = require('../lib/modelProxyAdapterFake');
const { createRegistry, resolve } = require('../lib/modelProxyRegistry');

test('models() declares a valid, registrable ModelEntry', () => {
  const registry = createRegistry({ adapters: [fakeAdapter] });
  const r = resolve(registry, 'fake-model-1');
  assert.ok(r);
  assert.equal(r.entry.adapterId, 'fake');
  assert.equal(r.entry.behavesAs, 'claude-opus-4-1-20250805');
  const rAlias = resolve(registry, 'fake-1');
  assert.equal(rAlias.entry.id, 'fake-model-1');
});

async function collect(gen) {
  const out = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

test('default script (no metadata) yields a plain text reply and stop', async () => {
  const events = await collect(fakeAdapter.run({ body: {} }));
  assert.deepEqual(events.map((e) => e.type), ['text', 'stop']);
});

test('"thinking" script yields thinking, thinking_state, text, usage, stop', async () => {
  const events = await collect(fakeAdapter.run({ body: { metadata: { fakeScript: 'thinking' } } }));
  assert.deepEqual(events.map((e) => e.type), ['thinking', 'thinking_state', 'text', 'usage', 'stop']);
});

test('"parallel-tools" script yields two interleaved tool calls', async () => {
  const events = await collect(fakeAdapter.run({ body: { metadata: { fakeScript: 'parallel-tools' } } }));
  const ids = new Set(events.filter((e) => e.type === 'tool_call').map((e) => e.id));
  assert.deepEqual([...ids].sort(), ['toolu_a', 'toolu_b']);
});

test('"pre-stream-throw" script throws before yielding anything, carrying err.anthropic', async () => {
  const gen = fakeAdapter.run({ body: { metadata: { fakeScript: 'pre-stream-throw' } } });
  await assert.rejects(() => gen.next(), (err) => {
    assert.equal(err.anthropic.status, 401);
    return true;
  });
});

test('"mid-stream-throw" script yields one event then throws', async () => {
  const gen = fakeAdapter.run({ body: { metadata: { fakeScript: 'mid-stream-throw' } } });
  const first = await gen.next();
  assert.equal(first.value.type, 'text');
  await assert.rejects(() => gen.next());
});
