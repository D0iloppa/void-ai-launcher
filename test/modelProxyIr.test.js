'use strict';

/*
 * lib/modelProxyIr.js 유닛 테스트 — IR → Anthropic SSE 시리얼라이저 / assembler.
 *
 * 실제 소켓 없이 res.write/writeHead/end 를 기록하는 가짜 res 만 쓴다. 어댑터는 스크립트된
 * 배열을 async generator 로 감싼 것으로 대체한다 (irEvents(...) 헬퍼). 시간·랜덤·네트워크에
 * 의존하지 않으므로 결정적이다.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { serializeToAnthropicSse, assembleAnthropicMessage } = require('../lib/modelProxyIr');

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

async function* irEvents(events) {
  for (const ev of events) yield ev;
}

// A generator that yields the given events, then throws `err` (used for mid-stream failures).
async function* irEventsThenThrow(events, err) {
  for (const ev of events) yield ev;
  throw err;
}

function makeFakeRes() {
  const frames = []; // { event, data }
  const writes = []; // raw chunks, for reconstructing the whole payload
  let headResult = null;
  let ended = false;
  let buffer = '';

  return {
    frames,
    writes,
    ended: () => ended,
    headResult: () => headResult,
    writeHead(status, headers) {
      headResult = { status, headers };
    },
    write(chunk) {
      writes.push(chunk);
      buffer += chunk;
      // Parse out complete "event: X\ndata: Y\n\n" frames as they accumulate.
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const lines = raw.split('\n');
        const eventLine = lines.find((l) => l.startsWith('event: '));
        const dataLine = lines.find((l) => l.startsWith('data: '));
        frames.push({
          event: eventLine ? eventLine.slice('event: '.length) : null,
          data: dataLine ? JSON.parse(dataLine.slice('data: '.length)) : null,
        });
      }
    },
    end() {
      ended = true;
    },
  };
}

function framesOfType(res, type) {
  return res.frames.filter((f) => f.event === type);
}

// ── A. each IR event type / basic serialization ─────────────────────────────────────────────

test('message_start fires exactly once, with model set to the client-requested string', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(irEvents([{ type: 'text', text: 'hi' }, { type: 'stop', reason: 'end_turn' }]), res, {
    requested: 'fake-model-1:high[1m]',
  });
  const starts = framesOfType(res, 'message_start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].data.message.model, 'fake-model-1:high[1m]');
  assert.deepEqual(starts[0].data.message.content, []);
  assert.equal(starts[0].data.message.stop_reason, null);
  assert.equal(res.headResult().status, 200);
  assert.equal(res.headResult().headers['content-type'], 'text/event-stream');
});

test('text event: single block, delta carries the text', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }, { type: 'stop', reason: 'end_turn' }]),
    res,
    { requested: 'm' }
  );
  const starts = framesOfType(res, 'content_block_start');
  const deltas = framesOfType(res, 'content_block_delta');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].data.content_block.type, 'text');
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].data.delta.text, 'hello ');
  assert.equal(deltas[1].data.delta.text, 'world');
  assert.equal(framesOfType(res, 'content_block_stop').length, 1);
});

test('thinking event: accumulates into one thinking block', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([{ type: 'thinking', text: 'step 1' }, { type: 'thinking', text: ' step 2' }, { type: 'stop', reason: 'end_turn' }]),
    res,
    { requested: 'm' }
  );
  const starts = framesOfType(res, 'content_block_start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].data.content_block.type, 'thinking');
  const deltas = framesOfType(res, 'content_block_delta').filter((f) => f.data.delta.type === 'thinking_delta');
  assert.equal(deltas.map((d) => d.data.delta.thinking).join(''), 'step 1 step 2');
});

test('tool_call/tool_args/tool_call_end: one tool_use block, args concatenate to valid JSON', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'tool_call', id: 'toolu_1', name: 'Read' },
      { type: 'tool_args', id: 'toolu_1', json: '{"path"' },
      { type: 'tool_args', id: 'toolu_1', json: ':"a.txt"}' },
      { type: 'tool_call_end', id: 'toolu_1' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    res,
    { requested: 'm' }
  );
  const start = framesOfType(res, 'content_block_start')[0];
  assert.equal(start.data.content_block.type, 'tool_use');
  assert.equal(start.data.content_block.id, 'toolu_1');
  assert.equal(start.data.content_block.name, 'Read');
  assert.deepEqual(start.data.content_block.input, {});
  const argDeltas = framesOfType(res, 'content_block_delta').filter((f) => f.data.delta.type === 'input_json_delta');
  const joined = argDeltas.map((d) => d.data.delta.partial_json).join('');
  assert.deepEqual(JSON.parse(joined), { path: 'a.txt' });
});

test('usage event: last-writer-wins accumulation including cache fields, reflected in message_delta', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'usage', input: 10, output: 1 },
      { type: 'text', text: 'x' },
      { type: 'usage', output: 20, cacheRead: 5, cacheWrite: 7 },
      { type: 'usage', input: 12 }, // last-writer-wins: input overwritten, output/cache untouched
      { type: 'stop', reason: 'end_turn' },
    ]),
    res,
    { requested: 'm' }
  );
  const delta = framesOfType(res, 'message_delta')[0];
  assert.deepEqual(delta.data.usage, {
    input_tokens: 12,
    output_tokens: 20,
    cache_creation_input_tokens: 7,
    cache_read_input_tokens: 5,
  });
});

test('usage arriving before the first content event is reflected in message_start', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'usage', input: 3 },
      { type: 'usage', input: 4, output: 1 },
      { type: 'text', text: 'x' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    res,
    { requested: 'm' }
  );
  const start = framesOfType(res, 'message_start')[0];
  assert.deepEqual(start.data.message.usage, {
    input_tokens: 4,
    output_tokens: 1,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  });
});

// ── block transitions ────────────────────────────────────────────────────────────────────────

test('text -> thinking -> text gets three distinct, monotonically increasing, non-overlapping indices', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'text', text: 'a' },
      { type: 'thinking', text: 'b' },
      { type: 'text', text: 'c' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    res,
    { requested: 'm' }
  );
  const starts = framesOfType(res, 'content_block_start');
  const stops = framesOfType(res, 'content_block_stop');
  assert.deepEqual(starts.map((s) => s.data.index), [0, 1, 2]);
  assert.deepEqual(stops.map((s) => s.data.index), [0, 1, 2]);
  assert.equal(starts[0].data.content_block.type, 'text');
  assert.equal(starts[1].data.content_block.type, 'thinking');
  assert.equal(starts[2].data.content_block.type, 'text');
  // every block that starts eventually stops, and a closed block is never reopened
  assertNoOverlap(res);
});

function assertNoOverlap(res) {
  const opened = new Set();
  const closedOnce = new Set();
  for (const f of res.frames) {
    if (f.event === 'content_block_start') {
      assert.ok(!closedOnce.has(f.data.index), `block ${f.data.index} reopened after close`);
      assert.ok(!opened.has(f.data.index), `block ${f.data.index} opened twice`);
      opened.add(f.data.index);
    }
    if (f.event === 'content_block_stop') {
      assert.ok(opened.has(f.data.index), `block ${f.data.index} stopped without starting`);
      opened.delete(f.data.index);
      closedOnce.add(f.data.index);
    }
  }
  assert.equal(opened.size, 0, 'a block was left open at stream end');
}

// ── parallel tool calls interleaved ──────────────────────────────────────────────────────────

test('parallel tool calls emitted interleaved produce two non-overlapping tool_use blocks with unmixed arguments', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'tool_call', id: 'A', name: 'Read' },
      { type: 'tool_call', id: 'B', name: 'Write' },
      { type: 'tool_args', id: 'A', json: '{"a":1' },
      { type: 'tool_args', id: 'B', json: '{"b":2' },
      { type: 'tool_args', id: 'A', json: '}' },
      { type: 'tool_call_end', id: 'A' },
      { type: 'tool_args', id: 'B', json: '}' },
      { type: 'tool_call_end', id: 'B' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    res,
    { requested: 'm' }
  );
  assertNoOverlap(res);
  const starts = framesOfType(res, 'content_block_start');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].data.content_block.id, 'A');
  assert.equal(starts[1].data.content_block.id, 'B');

  const argsByIndex = new Map();
  for (const f of framesOfType(res, 'content_block_delta')) {
    if (f.data.delta.type !== 'input_json_delta') continue;
    argsByIndex.set(f.data.index, (argsByIndex.get(f.data.index) || '') + f.data.delta.partial_json);
  }
  assert.deepEqual(JSON.parse(argsByIndex.get(0)), { a: 1 });
  assert.deepEqual(JSON.parse(argsByIndex.get(1)), { b: 2 });
});

// ── thinking_state ───────────────────────────────────────────────────────────────────────────

test('thinking_state with an open thinking block: signature_delta appears immediately before that block\'s content_block_stop', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'thinking', text: 'reasoning' },
      { type: 'thinking_state', state: 'blob-1' },
      { type: 'text', text: 'answer' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    res,
    { requested: 'm', adapterId: 'fake' }
  );
  const framesForBlock0 = res.frames.filter((f) => f.data && f.data.index === 0);
  const kinds = framesForBlock0.map((f) => (f.event === 'content_block_delta' ? f.data.delta.type : f.event));
  assert.deepEqual(kinds, ['content_block_start', 'thinking_delta', 'signature_delta', 'content_block_stop']);
  const sigFrame = framesForBlock0.find((f) => f.event === 'content_block_delta' && f.data.delta.type === 'signature_delta');
  assert.match(sigFrame.data.delta.signature, /^vmp1:fake:/);
});

test('thinking_state with no open thinking block opens an empty thinking block carrying just the signature', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([{ type: 'thinking_state', state: 'blob-2' }, { type: 'text', text: 'x' }, { type: 'stop', reason: 'end_turn' }]),
    res,
    { requested: 'm' }
  );
  const starts = framesOfType(res, 'content_block_start');
  assert.equal(starts[0].data.content_block.type, 'thinking');
  const block0Frames = res.frames.filter((f) => f.data && f.data.index === 0);
  const thinkingDeltas = block0Frames.filter((f) => f.event === 'content_block_delta' && f.data.delta.type === 'thinking_delta');
  assert.equal(thinkingDeltas.length, 0); // no thinking text, only the signature
  const sig = block0Frames.find((f) => f.event === 'content_block_delta' && f.data.delta.type === 'signature_delta');
  assert.ok(sig, 'expected a signature_delta on the synthesized empty thinking block');
});

// ── tolerance paths (not covered elsewhere in this file) ────────────────────────────────────

test('a text event arriving while a tool_use block is still open (no tool_call_end) closes the open block first', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'tool_call', id: 'toolu_1', name: 'Read' },
      { type: 'tool_args', id: 'toolu_1', json: '{"path":"a"}' },
      // no tool_call_end — text arrives while the tool_use block is still open
      { type: 'text', text: 'meanwhile...' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    res,
    { requested: 'm' }
  );
  assertNoOverlap(res); // the key assertion: the tool_use block must have been closed, not left open/overlapping
  const starts = framesOfType(res, 'content_block_start');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].data.content_block.type, 'tool_use');
  assert.equal(starts[1].data.content_block.type, 'text');
  assert.deepEqual(starts.map((s) => s.data.index), [0, 1]);
  // forced to tool_use since a tool_use block was emitted, even though it was closed early by the text event
  assert.equal(framesOfType(res, 'message_delta')[0].data.delta.stop_reason, 'tool_use');
});

test('tool_args arriving before any tool_call for that id is tolerated: a synthetic entry is created rather than dropping the data', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'tool_args', id: 'toolu_orphan', json: '{"x":1}' },
      { type: 'tool_call_end', id: 'toolu_orphan' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    res,
    { requested: 'm' }
  );
  assertNoOverlap(res);
  const start = framesOfType(res, 'content_block_start')[0];
  assert.equal(start.data.content_block.type, 'tool_use');
  assert.equal(start.data.content_block.id, 'toolu_orphan');
  assert.equal(start.data.content_block.name, ''); // no name was ever supplied
  const argDeltas = framesOfType(res, 'content_block_delta').filter((f) => f.data.delta.type === 'input_json_delta');
  const joined = argDeltas.map((d) => d.data.delta.partial_json).join('');
  assert.deepEqual(JSON.parse(joined), { x: 1 });
});

test('assembler also tolerates tool_args-before-tool_call, degrading to an empty name rather than dropping the call', async () => {
  const msg = await assembleAnthropicMessage(
    irEvents([
      { type: 'tool_args', id: 'toolu_orphan2', json: '{"y":2}' },
      { type: 'tool_call_end', id: 'toolu_orphan2' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    { requested: 'm' }
  );
  assert.equal(msg.content.length, 1);
  assert.equal(msg.content[0].type, 'tool_use');
  assert.equal(msg.content[0].id, 'toolu_orphan2');
  assert.equal(msg.content[0].name, '');
  assert.deepEqual(msg.content[0].input, { y: 2 });
});

// ── stop_reason forcing ──────────────────────────────────────────────────────────────────────

test('stop_reason is forced to tool_use if any tool_use block was emitted, regardless of adapter-declared reason', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(
    irEvents([
      { type: 'tool_call', id: 'A', name: 'Read' },
      { type: 'tool_args', id: 'A', json: '{}' },
      { type: 'tool_call_end', id: 'A' },
      { type: 'stop', reason: 'end_turn' }, // adapter says end_turn
    ]),
    res,
    { requested: 'm' }
  );
  const delta = framesOfType(res, 'message_delta')[0];
  assert.equal(delta.data.delta.stop_reason, 'tool_use');
});

test('stop_reason passes through unmodified when no tool_use block was emitted', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(irEvents([{ type: 'text', text: 'x' }, { type: 'stop', reason: 'max_tokens' }]), res, {
    requested: 'm',
  });
  const delta = framesOfType(res, 'message_delta')[0];
  assert.equal(delta.data.delta.stop_reason, 'max_tokens');
});

// ── generator ends without stop ──────────────────────────────────────────────────────────────

test('a generator ending without a stop event gets open blocks closed and end_turn synthesized', async () => {
  const res = makeFakeRes();
  await serializeToAnthropicSse(irEvents([{ type: 'text', text: 'unfinished' }]), res, { requested: 'm' });
  assertNoOverlap(res);
  const delta = framesOfType(res, 'message_delta')[0];
  assert.equal(delta.data.delta.stop_reason, 'end_turn');
  assert.equal(framesOfType(res, 'message_stop').length, 1);
});

// ── mid-stream throw ─────────────────────────────────────────────────────────────────────────

test('an adapter throwing after the stream started produces an error frame and no message_stop', async () => {
  const res = makeFakeRes();
  const err = new Error('upstream exploded');
  await serializeToAnthropicSse(irEventsThenThrow([{ type: 'text', text: 'partial' }], err), res, { requested: 'm' });
  assert.equal(framesOfType(res, 'message_stop').length, 0);
  const errFrames = framesOfType(res, 'error');
  assert.equal(errFrames.length, 1);
  assert.equal(errFrames[0].data.type, 'error');
  assert.match(errFrames[0].data.error.message, /^\[void model-proxy\] upstream exploded$/);
  assert.ok(res.ended(), 'res.end() should still be called after an error frame');
});

test('an adapter throwing before the first event propagates to the caller (no frames, no headers)', async () => {
  const res = makeFakeRes();
  const err = new Error('auth failed');
  await assert.rejects(
    () => serializeToAnthropicSse(irEventsThenThrow([], err), res, { requested: 'm' }),
    /auth failed/
  );
  assert.equal(res.frames.length, 0);
  assert.equal(res.headResult(), null);
  assert.equal(res.ended(), false);
});

// ── assembler ─────────────────────────────────────────────────────────────────────────────────

test('assembler produces an equivalent message from the identical IR sequence as the serializer', async () => {
  const script = [
    { type: 'thinking', text: '계산' },
    { type: 'thinking_state', state: 'blob' },
    { type: 'text', text: '답: ' },
    { type: 'text', text: '42' },
    { type: 'tool_call', id: 'toolu_1', name: 'Read' },
    { type: 'tool_args', id: 'toolu_1', json: '{"p' },
    { type: 'tool_args', id: 'toolu_1', json: 'ath":"a"}' },
    { type: 'tool_call_end', id: 'toolu_1' },
    { type: 'usage', input: 10, output: 20 },
    { type: 'stop', reason: 'end_turn' },
  ];
  const meta = { requested: 'fake-model-1', adapterId: 'fake' };

  const res = makeFakeRes();
  await serializeToAnthropicSse(irEvents(script), res, meta);
  const msg = await assembleAnthropicMessage(irEvents(script), meta);

  // Reconstruct an "assembled-from-SSE-shape" view from the recorded frames for comparison.
  assert.equal(msg.model, 'fake-model-1');
  assert.equal(msg.stop_reason, 'tool_use'); // forced, same as the SSE message_delta
  assert.deepEqual(msg.usage, { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
  assert.equal(msg.content.length, 3);
  assert.equal(msg.content[0].type, 'thinking');
  assert.equal(msg.content[0].thinking, '계산');
  assert.match(msg.content[0].signature, /^vmp1:fake:/);
  assert.equal(msg.content[1].type, 'text');
  assert.equal(msg.content[1].text, '답: 42');
  assert.equal(msg.content[2].type, 'tool_use');
  assert.equal(msg.content[2].id, 'toolu_1');
  assert.equal(msg.content[2].name, 'Read');
  assert.deepEqual(msg.content[2].input, { path: 'a' });

  // Cross-check against the SSE frames: same stop_reason and usage, same block ordering by type.
  const sseDelta = framesOfType(res, 'message_delta')[0];
  assert.equal(sseDelta.data.delta.stop_reason, msg.stop_reason);
  assert.deepEqual(sseDelta.data.usage, msg.usage);
  const sseBlockTypes = framesOfType(res, 'content_block_start').map((f) => f.data.content_block.type);
  assert.deepEqual(sseBlockTypes, msg.content.map((b) => b.type));
});

test('assembler reproduces the §5 worked IR->SSE example\'s block ordering exactly', async () => {
  const script = [
    { type: 'thinking', text: '계산' },
    { type: 'thinking_state', state: 'blob' },
    { type: 'text', text: '답: ' },
    { type: 'text', text: '42' },
    { type: 'tool_call', id: 'toolu_1', name: 'Read' },
    { type: 'tool_args', id: 'toolu_1', json: '{"p' },
    { type: 'tool_args', id: 'toolu_1', json: 'ath":"a"}' },
    { type: 'tool_call_end', id: 'toolu_1' },
    { type: 'usage', input: 10, output: 20 },
    { type: 'stop', reason: 'end_turn' },
  ];
  const res = makeFakeRes();
  await serializeToAnthropicSse(irEvents(script), res, { requested: 'm' });

  const seq = res.frames.map((f) => {
    if (f.event === 'content_block_delta') return `${f.event}:${f.data.index}:${f.data.delta.type}`;
    if (f.event === 'content_block_start' || f.event === 'content_block_stop') return `${f.event}:${f.data.index}`;
    return f.event;
  });
  assert.deepEqual(seq, [
    'message_start',
    'content_block_start:0',
    'content_block_delta:0:thinking_delta',
    'content_block_delta:0:signature_delta',
    'content_block_stop:0',
    'content_block_start:1',
    'content_block_delta:1:text_delta',
    'content_block_delta:1:text_delta',
    'content_block_stop:1',
    'content_block_start:2',
    'content_block_delta:2:input_json_delta',
    'content_block_delta:2:input_json_delta',
    'content_block_stop:2',
    'message_delta',
    'message_stop',
  ]);
  assert.equal(framesOfType(res, 'message_delta')[0].data.delta.stop_reason, 'tool_use');
});

test('assembler drops empty text blocks', async () => {
  const script = [{ type: 'text', text: '' }, { type: 'stop', reason: 'end_turn' }];
  const msg = await assembleAnthropicMessage(irEvents(script), { requested: 'm' });
  assert.deepEqual(msg.content, []);
});

test('assembler drops a thinking block only when both thinking text and signature are empty', async () => {
  // thinking event with empty text but a real signature must be KEPT.
  const kept = await assembleAnthropicMessage(
    irEvents([{ type: 'thinking_state', state: 's' }, { type: 'stop', reason: 'end_turn' }]),
    { requested: 'm' }
  );
  assert.equal(kept.content.length, 1);
  assert.equal(kept.content[0].type, 'thinking');
  assert.equal(kept.content[0].thinking, '');
  assert.notEqual(kept.content[0].signature, '');

  // A thinking block that somehow ends up with neither text nor signature (shouldn't normally
  // happen — thinking_state always sets a signature — but drop it defensively if it does).
  const dropped = await assembleAnthropicMessage(irEvents([{ type: 'stop', reason: 'end_turn' }]), { requested: 'm' });
  assert.deepEqual(dropped.content, []);
});

test('assembler degrades to input: {} when accumulated tool arguments are not valid JSON', async () => {
  const msg = await assembleAnthropicMessage(
    irEvents([
      { type: 'tool_call', id: 'toolu_1', name: 'Weird' },
      { type: 'tool_args', id: 'toolu_1', json: 'not { valid json' },
      { type: 'tool_call_end', id: 'toolu_1' },
      { type: 'stop', reason: 'end_turn' },
    ]),
    { requested: 'm' }
  );
  assert.equal(msg.content.length, 1);
  assert.equal(msg.content[0].type, 'tool_use');
  assert.equal(msg.content[0].id, 'toolu_1');
  assert.deepEqual(msg.content[0].input, {});
});

test('assembler: a mid-stream throw propagates as an ordinary rejection (no partial state leaks out)', async () => {
  const err = new Error('boom');
  await assert.rejects(
    () => assembleAnthropicMessage(irEventsThenThrow([{ type: 'text', text: 'partial' }], err), { requested: 'm' }),
    /boom/
  );
});

// ── streaming vs non-streaming equivalence (broader check) ──────────────────────────────────

test('streaming and non-streaming consumers agree on stop_reason/usage/content for a no-stop stream', async () => {
  const script = [{ type: 'text', text: 'a' }, { type: 'thinking', text: 'b' }, { type: 'usage', input: 1, output: 2 }];
  const res = makeFakeRes();
  await serializeToAnthropicSse(irEvents(script), res, { requested: 'm' });
  const msg = await assembleAnthropicMessage(irEvents(script), { requested: 'm' });

  const sseDelta = framesOfType(res, 'message_delta')[0];
  assert.equal(sseDelta.data.delta.stop_reason, 'end_turn');
  assert.equal(msg.stop_reason, 'end_turn');
  assert.deepEqual(sseDelta.data.usage, msg.usage);
  assert.equal(msg.content.length, 2);
  assertNoOverlap(res);
});
