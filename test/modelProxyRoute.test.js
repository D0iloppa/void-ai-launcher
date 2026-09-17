'use strict';

/*
 * lib/modelProxyRoute.js 유닛/통합 테스트.
 *
 * Spec: docs/model-proxy-adapter-design.md §7, §8, §10 (A/B/D/E/G 관련 항목).
 *
 * Strategy: build a real `route` via createRoute({...}), wrap it in
 * lib/modelProxy.js's makeEmbeddedServer (the same harness modelProxy.test.js uses), and drive it
 * with real http.request calls over loopback. This exercises the actual body-decoding pipeline
 * (decodeRequestBody) instead of hand-rolled req/res mocks, and lets us parse real SSE bytes.
 * `httpsRequestFn` is always a spy that fails the test if invoked, unless a test is specifically
 * proving the marker-stripped-passthrough path (which legitimately forwards to "Anthropic").
 *
 * No real network calls anywhere in this file.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');

const modelProxy = require('../lib/modelProxy');
const { createRoute, formatSignature, parseSignature, estimateTokens } = require('../lib/modelProxyRoute');
const fakeAdapter = require('../lib/modelProxyAdapterFake');

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

// Never throws synchronously (a synchronous throw from httpsRequestFn would escape
// forwardToAnthropic uncaught and hang the client's request instead of failing the test
// cleanly) — it just records whether it was invoked, and every test that expects "never
// touches upstream" asserts `called()` explicitly instead of relying on a thrown exception.
function upstreamSpy() {
  let called = false;
  const fn = (_options, resCallback) => {
    called = true;
    const fakeRes = new EventEmitter();
    fakeRes.statusCode = 200;
    fakeRes.headers = { 'content-type': 'application/json' };
    process.nextTick(() => { resCallback(fakeRes); fakeRes.emit('data', Buffer.from('{"ok":true}')); fakeRes.emit('end'); });
    return { on() {}, end() {} };
  };
  return { fn, called: () => called };
}

async function startServer(routeOpts) {
  const spy = upstreamSpy();
  const route = createRoute({
    adapters: [fakeAdapter],
    log: () => {},
    firstEventTimeoutMs: 20000,
    idleTimeoutMs: 20000,
    ...routeOpts,
    httpsRequestFn: routeOpts.httpsRequestFn || spy.fn,
  });
  const embedded = modelProxy.makeEmbeddedServer({ route, log: () => {}, httpsRequestFn: spy.fn });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;
  return {
    port,
    upstreamCalled: spy.called,
    close: () => embedded.close(),
  };
}

function postRaw({ port, path = '/v1/messages', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path,
      headers: { host: 'api.anthropic.com', 'content-length': String(buf.length), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(buf);
  });
}

function post(opts) {
  return postRaw({ ...opts, body: JSON.stringify(opts.json) });
}

function parseSseFrames(text) {
  return text
    .split('\n\n')
    .filter((chunk) => chunk.trim() !== '')
    .map((chunk) => {
      const lines = chunk.split('\n');
      const eventLine = lines.find((l) => l.startsWith('event: '));
      const dataLine = lines.find((l) => l.startsWith('data: '));
      return {
        event: eventLine ? eventLine.slice('event: '.length) : null,
        data: dataLine ? JSON.parse(dataLine.slice('data: '.length)) : null,
      };
    });
}

// ── A. fail-safe / passthrough invariant ────────────────────────────────────────────────────

test('A1: an unknown model with no signature marker declines routing (byte-identical passthrough responsibility left to forwardToAnthropic)', async () => {
  const server = await startServer({});
  const payload = JSON.stringify({ model: 'claude-opus-4-1-20250805', messages: [] });
  // Build the route directly to check its return value (false == "did not handle").
  const route = createRoute({ adapters: [fakeAdapter], log: () => {} });
  const body = modelProxy.decodeRequestBody(Buffer.from(payload, 'utf8'), 'identity', () => {});
  const fakeReq = { url: '/v1/messages', headers: {} };
  const handled = await route({ req: fakeReq, res: {}, method: 'POST', body, log: () => {} });
  assert.equal(handled, false, 'an unknown model must decline so modelProxy.js forwards untouched');
  server.close();
});

test('A4: fake-model-1 requested while the fake adapter is NOT registered also declines (passthrough) — proxy for "adapter load failed"', async () => {
  const route = createRoute({ adapters: [], log: () => {} }); // fake adapter NOT registered
  const payload = JSON.stringify({ model: 'fake-model-1', messages: [] });
  const body = modelProxy.decodeRequestBody(Buffer.from(payload, 'utf8'), 'identity', () => {});
  const fakeReq = { url: '/v1/messages', headers: {} };
  const handled = await route({ req: fakeReq, res: {}, method: 'POST', body, log: () => {} });
  assert.equal(handled, false);
});

// ── B. routing actually diverges + never touches upstream for a resolved model ─────────────

test('B5/D20: a resolved fake-model-1 request never contacts the upstream, streaming path', async () => {
  const server = await startServer({});
  const res = await post({
    port: server.port,
    json: { model: 'fake-model-1', stream: true, messages: [], metadata: { fakeScript: 'text' } },
  });
  assert.equal(res.status, 200);
  assert.equal(server.upstreamCalled(), false);
  const frames = parseSseFrames(res.text);
  assert.ok(frames.some((f) => f.event === 'message_start'));
  assert.ok(frames.some((f) => f.event === 'message_stop'));
  server.close();
});

test('B5/D20: a resolved fake-model-1 request never contacts the upstream, non-streaming path', async () => {
  const server = await startServer({});
  const res = await post({
    port: server.port,
    json: { model: 'fake-1:high[1m]', stream: false, messages: [], metadata: { fakeScript: 'text' } },
  });
  assert.equal(res.status, 200);
  assert.equal(server.upstreamCalled(), false);
  const msg = JSON.parse(res.text);
  assert.equal(msg.model, 'fake-1:high[1m]'); // requested string preserved verbatim
  assert.equal(msg.content[0].text, 'hello from fake adapter');
  server.close();
});

test('B6: alias/colon-effort/[Nm]/adapter-prefix combos all route to the same fake adapter and never touch upstream', async () => {
  const server = await startServer({});
  for (const model of ['fake-model-1', 'fake-1', 'fake-model-1:high', 'fake/fake-1:high[2m]']) {
    const res = await post({ port: server.port, json: { model, stream: false, messages: [] } });
    assert.equal(res.status, 200, `model spelling "${model}" should route`);
  }
  assert.equal(server.upstreamCalled(), false);
  server.close();
});

test('B7b: the rejected hyphen-effort spelling still falls through to passthrough (declines routing)', async () => {
  const route = createRoute({ adapters: [fakeAdapter], log: () => {} });
  const payload = JSON.stringify({ model: 'fake-model-1-high', messages: [] });
  const body = modelProxy.decodeRequestBody(Buffer.from(payload, 'utf8'), 'identity', () => {});
  const handled = await route({ req: { url: '/v1/messages', headers: {} }, res: {}, method: 'POST', body, log: () => {} });
  assert.equal(handled, false);
});

// ── D. failure semantics ────────────────────────────────────────────────────────────────────

test('D15/16: pre-stream throw with err.anthropic maps to that status/type, upstream never contacted, [void model-proxy] prefix present', async () => {
  const server = await startServer({});
  const res = await post({
    port: server.port,
    json: { model: 'fake-model-1', stream: true, messages: [], metadata: { fakeScript: 'pre-stream-throw' } },
  });
  assert.equal(res.status, 401);
  const body = JSON.parse(res.text);
  assert.equal(body.error.type, 'authentication_error');
  assert.match(body.error.message, /^\[void model-proxy\]/);
  assert.equal(server.upstreamCalled(), false);
  server.close();
});

test('D17: an out-of-range err.anthropic.status clamps to 502', async () => {
  const server = await startServer({});
  // Build a one-off adapter whose run() throws a bogus status.
  const weirdAdapter = {
    id: 'weird',
    models: () => [{
      id: 'weird-model', adapterId: 'weird', providerModel: 'x', displayName: 'W', description: 'd',
      behavesAs: 'claude-opus-4-1-20250805', contextWindow: 1000, maxOutputTokens: 100,
      supportsImages: false, efforts: [], defaultEffort: '',
    }],
    run: async function* () {
      throw Object.assign(new Error('weird status'), { anthropic: { status: 418, type: 'api_error', message: 'weird status' } });
    },
  };
  const spy = upstreamSpy();
  const route = createRoute({ adapters: [weirdAdapter], log: () => {}, httpsRequestFn: spy.fn });
  const embedded = modelProxy.makeEmbeddedServer({ route, log: () => {}, httpsRequestFn: spy.fn });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;
  const res = await post({ port, json: { model: 'weird-model', stream: true, messages: [] } });
  assert.equal(res.status, 502);
  embedded.close();
  server.close();
});

test('D18: a stream-started-then-throw yields an SSE error frame with no message_stop', async () => {
  const server = await startServer({});
  const res = await post({
    port: server.port,
    json: { model: 'fake-model-1', stream: true, messages: [], metadata: { fakeScript: 'mid-stream-throw' } },
  });
  assert.equal(res.status, 200); // headers already sent before the throw, can't change status now
  const frames = parseSseFrames(res.text);
  assert.equal(frames.filter((f) => f.event === 'message_stop').length, 0);
  const errFrame = frames.find((f) => f.event === 'error');
  assert.ok(errFrame);
  assert.match(errFrame.data.error.message, /\[void model-proxy\]/);
  server.close();
});

test('D18b: the SAME mid-stream throw, on the non-streaming path, produces a clean HTTP error (no partial JSON, no SSE)', async () => {
  const server = await startServer({});
  const res = await post({
    port: server.port,
    json: { model: 'fake-model-1', stream: false, messages: [], metadata: { fakeScript: 'mid-stream-throw' } },
  });
  assert.equal(res.status, 502);
  const body = JSON.parse(res.text);
  assert.equal(body.type, 'error');
  assert.match(body.error.message, /\[void model-proxy\]/);
  server.close();
});

test('D19: a first-event timeout yields 504', async () => {
  const spy = upstreamSpy();
  const neverYields = {
    id: 'slow',
    models: () => [{
      id: 'slow-model', adapterId: 'slow', providerModel: 'x', displayName: 'S', description: 'd',
      behavesAs: 'claude-opus-4-1-20250805', contextWindow: 1000, maxOutputTokens: 100,
      supportsImages: false, efforts: [], defaultEffort: '',
    }],
    run: async function* () {
      // unref'd and still far longer than the test's own timeout — must never keep the process
      // alive after the test's assertions are done (design doc: no real multi-second waits).
      await new Promise((resolve) => { const t = setTimeout(resolve, 5000); t.unref(); });
      yield { type: 'text', text: 'too late' };
    },
  };
  const route = createRoute({ adapters: [neverYields], log: () => {}, httpsRequestFn: spy.fn, firstEventTimeoutMs: 25, idleTimeoutMs: 25 });
  const embedded = modelProxy.makeEmbeddedServer({ route, log: () => {}, httpsRequestFn: spy.fn });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;
  const res = await post({ port, json: { model: 'slow-model', stream: true, messages: [] } });
  assert.equal(res.status, 504);
  assert.equal(spy.called(), false);
  embedded.close();
});

// ── E. signature round trip and marker removal ──────────────────────────────────────────────

test('E-shared-format: formatSignature/parseSignature round-trip a state string intact', () => {
  const sig = formatSignature('fake', 'opaque-reasoning-blob-with-:-colons-and-💥-unicode');
  assert.match(sig, /^vmp1:fake:/);
  const parsed = parseSignature(sig);
  assert.equal(parsed.adapterId, 'fake');
  assert.equal(parsed.state, 'opaque-reasoning-blob-with-:-colons-and-💥-unicode');
});

test('E21: a thinking_state emitted on the response side round-trips through proxy_state on the next request, and a different adapterId is filtered to null', async () => {
  const { serializeToAnthropicSse } = require('../lib/modelProxyIr');
  // Response side: reuse THIS module's formatSignature via meta, exactly as modelProxyRoute does
  // in production — proving both directions share one function, not two that happen to agree.
  async function* ir() {
    yield { type: 'thinking', text: 'r' };
    yield { type: 'thinking_state', state: 'my-secret-reasoning-state' };
    yield { type: 'text', text: 'ok' };
    yield { type: 'stop', reason: 'end_turn' };
  }
  const frames = [];
  const fakeRes = {
    writeHead() {},
    write(chunk) { frames.push(chunk); },
    end() {},
  };
  await serializeToAnthropicSse(ir(), fakeRes, { requested: 'fake-model-1', adapterId: 'fake', formatSignature });
  const full = frames.join('');
  const sigMatch = full.match(/"signature":"([^"]+)"/);
  assert.ok(sigMatch, 'expected a signature_delta frame');
  const signature = sigMatch[1];

  // Request side: that signature comes back on an assistant thinking block next turn.
  const server = await startServer({});
  const res = await post({
    port: server.port,
    json: {
      model: 'fake-model-1',
      stream: false,
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'r', signature }] },
      ],
    },
  });
  assert.equal(res.status, 200);
  server.close();

  // Directly verify injectProxyState's behavior (what the adapter actually receives).
  const { injectProxyState } = require('../lib/modelProxyRoute');
  const injected = injectProxyState({
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'r', signature }] }],
  }, 'fake');
  assert.equal(injected.messages[0].content[0].proxy_state, 'my-secret-reasoning-state');

  // A signature from a DIFFERENT adapterId must be filtered to null, not leaked across providers.
  const injectedOther = injectProxyState({
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'r', signature }] }],
  }, 'some-other-adapter');
  assert.equal(injectedOther.messages[0].content[0].proxy_state, null);
});

test('E22: a request with no marker at all is untouched (declines routing) even when the model is unknown', async () => {
  const route = createRoute({ adapters: [fakeAdapter], log: () => {} });
  const rawBody = Buffer.from(JSON.stringify({
    model: 'claude-opus-4-1-20250805',
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'sig_real_anthropic_abc' }] }],
  }), 'utf8');
  const body = modelProxy.decodeRequestBody(rawBody, 'identity', () => {});
  const handled = await route({ req: { url: '/v1/messages', headers: {} }, res: {}, method: 'POST', body, log: () => {} });
  assert.equal(handled, false, 'no vmp1: marker present -> must not intervene at all');
});

test('E23: a request whose body carries our marker on an unknown (passthrough-bound) model gets that thinking block stripped, others left alone, content-encoding dropped', async () => {
  const ourSig = formatSignature('fake', 'leftover-state');
  const bodyJson = {
    model: 'claude-opus-4-1-20250805', // NOT one of ours -> would-be passthrough
    messages: [
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'ours', signature: ourSig },
        { type: 'thinking', thinking: 'theirs', signature: 'sig_real_anthropic_xyz' },
        { type: 'text', text: 'hello' },
      ] },
    ],
  };
  const rawBody = Buffer.from(JSON.stringify(bodyJson), 'utf8');
  const body = modelProxy.decodeRequestBody(rawBody, 'identity', () => {});

  let forwardedBody = null;
  let forwardedHeaders = null;
  const spy = (options, resCallback) => {
    forwardedHeaders = options.headers;
    const fakeRes = new EventEmitter();
    fakeRes.statusCode = 200;
    fakeRes.headers = {};
    process.nextTick(() => { resCallback(fakeRes); fakeRes.emit('end'); });
    return { on() {}, end(arg) { forwardedBody = arg; } };
  };

  const route = createRoute({ adapters: [fakeAdapter], log: () => {}, httpsRequestFn: spy });
  const fakeReq = { url: '/v1/messages', headers: { host: 'api.anthropic.com', 'content-encoding': 'identity' } };
  const fakeRes = { writeHead() {}, write() {}, end() {} };
  const handled = await route({ req: fakeReq, res: fakeRes, method: 'POST', body, log: () => {} });
  assert.equal(handled, true, 'a marker-carrying passthrough must be handled by this module, not left to a byte-identical forward');

  assert.ok(forwardedBody, 'expected the rewritten body to have been forwarded');
  const rewritten = JSON.parse(forwardedBody.toString('utf8'));
  const content = rewritten.messages[0].content;
  assert.equal(content.length, 2, 'the vmp1:-signed thinking block must be removed, the other two blocks kept');
  assert.equal(content[0].signature, 'sig_real_anthropic_xyz', 'the genuine Anthropic-signed block must survive');
  assert.equal(content[1].text, 'hello');
  assert.equal(forwardedHeaders['content-encoding'], undefined, 'content-encoding must be dropped when the body is rewritten');
});

// ── G. count_tokens ──────────────────────────────────────────────────────────────────────────

test('G26: an unresolved (Anthropic) model on count_tokens declines routing (passthrough), never touching upstream through this module', async () => {
  const route = createRoute({ adapters: [fakeAdapter], log: () => {} });
  const rawBody = Buffer.from(JSON.stringify({ model: 'claude-opus-4-1-20250805', messages: [] }), 'utf8');
  const body = modelProxy.decodeRequestBody(rawBody, 'identity', () => {});
  const handled = await route({ req: { url: '/v1/messages/count_tokens', headers: {} }, res: {}, method: 'POST', body, log: () => {} });
  assert.equal(handled, false);
});

test('G27: fake model count_tokens estimates >=1 tokens, JSON shape {input_tokens:N}, never touches upstream', async () => {
  const server = await startServer({});
  const res = await postRaw({
    port: server.port,
    path: '/v1/messages/count_tokens',
    body: JSON.stringify({ model: 'fake-model-1', messages: [{ role: 'user', content: 'hello there' }] }),
  });
  assert.equal(res.status, 200);
  const parsed = JSON.parse(res.text);
  assert.ok(Number.isInteger(parsed.input_tokens) && parsed.input_tokens >= 1);
  assert.equal(server.upstreamCalled(), false);
  server.close();
});

test('G28: tools[] alone with empty messages still yields a non-zero estimate', () => {
  const n = estimateTokens({
    messages: [],
    tools: [{ name: 'Read', description: 'reads a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
  });
  assert.ok(n >= 1);
  const nothing = estimateTokens({ messages: [] });
  assert.ok(n > nothing, 'tools[] must contribute to the estimate, not be silently dropped');
});

test('estimateTokens: empty/garbage input never returns less than 1', () => {
  assert.equal(estimateTokens(null), 1);
  assert.equal(estimateTokens({}), 1);
  assert.ok(estimateTokens({ messages: [] }) >= 1);
});

test('count_tokens: adapter-provided countTokens override is used instead of the shared estimator', async () => {
  const overrideAdapter = {
    id: 'ov',
    models: () => [{
      id: 'ov-model', adapterId: 'ov', providerModel: 'x', displayName: 'O', description: 'd',
      behavesAs: 'claude-opus-4-1-20250805', contextWindow: 1000, maxOutputTokens: 100,
      supportsImages: false, efforts: [], defaultEffort: '',
    }],
    run: async function* () {},
    countTokens: () => 4242,
  };
  const spy = upstreamSpy();
  const route = createRoute({ adapters: [overrideAdapter], log: () => {}, httpsRequestFn: spy.fn });
  const embedded = modelProxy.makeEmbeddedServer({ route, log: () => {}, httpsRequestFn: spy.fn });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;
  const res = await postRaw({ port, path: '/v1/messages/count_tokens', body: JSON.stringify({ model: 'ov-model', messages: [] }) });
  assert.deepEqual(JSON.parse(res.text), { input_tokens: 4242 });
  embedded.close();
});

// ── C-adjacent: parallel tool calls actually flow through this module's real dispatch path ────

test('parallel-tools script produces two non-overlapping tool_use blocks end to end through the route', async () => {
  const server = await startServer({});
  const res = await post({
    port: server.port,
    json: { model: 'fake-model-1', stream: false, messages: [], metadata: { fakeScript: 'parallel-tools' } },
  });
  assert.equal(res.status, 200);
  const msg = JSON.parse(res.text);
  const toolBlocks = msg.content.filter((b) => b.type === 'tool_use');
  assert.equal(toolBlocks.length, 2);
  assert.deepEqual(toolBlocks.find((b) => b.id === 'toolu_a').input, { path: 'a' });
  assert.deepEqual(toolBlocks.find((b) => b.id === 'toolu_b').input, { path: 'b' });
  server.close();
});
