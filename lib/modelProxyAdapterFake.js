'use strict';

/*
 * lib/modelProxyAdapterFake.js — test-only fake adapter (design doc §10, §14 item 6).
 *
 * NOT registered by default anywhere in this repo. lib/modelProxy.js's defaultBuildRoute never
 * sees it unless a caller (a test, or a future launcher.js change) explicitly passes it in
 * `adapters`. It exists so Phase 2's routing/IR/registry machinery is verifiable end-to-end with
 * zero real provider code (§9) and doubles as an executable reference for Phase 3 authors.
 *
 * Scripted via `body.metadata.fakeScript` — reading a non-standard body field is explicitly
 * allowed by the adapter contract (§4: "body.metadata 같은 비표준 필드도 볼 수 있다").
 *
 *   'pre-stream-throw' — throws before any yield (§7 D-15/16).
 *   'mid-stream-throw' — yields one event, then throws (§7 D-18).
 *   'thinking'         — a thinking block + thinking_state + text (round-trips via proxy_state).
 *   'parallel-tools'   — two interleaved tool calls (§10 C-10).
 *   (default/'text')   — plain text reply, no thinking, no tools.
 */

const ID = 'fake';

function models() {
  return [{
    id: 'fake-model-1',
    adapterId: ID,
    providerModel: 'fake-upstream-slug-1',
    displayName: 'Fake Model 1',
    description: 'A fake model for Phase 2 verification — never calls a real provider.',
    behavesAs: 'claude-opus-4-1-20250805',
    contextWindow: 200000,
    maxOutputTokens: 8192,
    supportsImages: false,
    efforts: ['low', 'high'],
    defaultEffort: 'low',
    aliases: ['fake-1'],
  }];
}

async function* run(ctx) {
  const script = (ctx.body && ctx.body.metadata && ctx.body.metadata.fakeScript) || 'text';

  if (script === 'pre-stream-throw') {
    throw Object.assign(new Error('fake adapter: pre-stream failure'), {
      anthropic: { status: 401, type: 'authentication_error', message: 'fake adapter: pre-stream failure' },
    });
  }

  if (script === 'thinking') {
    yield { type: 'thinking', text: 'pondering...' };
    yield { type: 'thinking_state', state: 'opaque-reasoning-blob' };
    yield { type: 'text', text: 'the answer is 42' };
    yield { type: 'usage', input: 10, output: 5 };
    yield { type: 'stop', reason: 'end_turn' };
    return;
  }

  if (script === 'parallel-tools') {
    yield { type: 'tool_call', id: 'toolu_a', name: 'Read' };
    yield { type: 'tool_call', id: 'toolu_b', name: 'Write' };
    yield { type: 'tool_args', id: 'toolu_b', json: '{"path":"b"' };
    yield { type: 'tool_args', id: 'toolu_a', json: '{"path":"a"}' };
    yield { type: 'tool_call_end', id: 'toolu_a' };
    yield { type: 'tool_args', id: 'toolu_b', json: '}' };
    yield { type: 'tool_call_end', id: 'toolu_b' };
    yield { type: 'stop', reason: 'end_turn' };
    return;
  }

  if (script === 'mid-stream-throw') {
    yield { type: 'text', text: 'partial...' };
    throw new Error('fake adapter: mid-stream failure');
  }

  yield { type: 'text', text: 'hello from fake adapter' };
  yield { type: 'stop', reason: 'end_turn' };
}

module.exports = { id: ID, models, run };
