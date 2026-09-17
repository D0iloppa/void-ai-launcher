'use strict';

/*
 * lib/modelProxy.js 유닛/통합 테스트.
 *
 * 실제 인터넷에는 절대 나가지 않는다 — "업스트림"은 이 테스트가 로컬에 띄우는 https 서버
 * (자체 서명, rejectUnauthorized:false 로 신뢰)로 대체하고, CA 는 fsImpl 을 주입해 임시
 * 디렉토리에만 쓴다(lib/modelProxyCa.js 테스트와 동일 관례). storageDir() 를 실제
 * ~/.config/void-launcher/ 로부터 격리하기 위해 require 전에 XDG_CONFIG_HOME 을 임시
 * 디렉토리로 돌린다.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const tls = require('tls');
const https = require('https');
const zlib = require('zlib');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-test-'));

const forge = require('node-forge');
const modelProxy = require('../lib/modelProxy');
const modelProxyCa = require('../lib/modelProxyCa');

// ── isInterceptedHost (pure routing decision) ───────────────────────────────────────────

test('isInterceptedHost: true only for hosts in the configured set', () => {
  assert.equal(modelProxy.isInterceptedHost('api.anthropic.com', ['api.anthropic.com']), true);
  assert.equal(modelProxy.isInterceptedHost('example.com', ['api.anthropic.com']), false);
  assert.equal(modelProxy.isInterceptedHost('api.anthropic.com', modelProxy.DEFAULT_HOSTS), true);
});

// ── decodeRequestBody / extractModel ─────────────────────────────────────────────────────
// decodeRequestBody is the Phase 2 rename of decodeForInspection: it's no longer inspection
// only, routing decisions depend on its parsed output, so it returns a shared body context
// { raw, text, json, encoding, readable } instead of a bare string.

test('decodeRequestBody: identity passthrough decodes as plain utf8 and parses JSON', () => {
  const body = Buffer.from(JSON.stringify({ model: 'claude-x' }), 'utf8');
  const ctx = modelProxy.decodeRequestBody(body, 'identity', () => {});
  assert.equal(ctx.readable, true);
  assert.equal(ctx.json.model, 'claude-x');
});

test('decodeRequestBody: no content-encoding header defaults to identity', () => {
  const body = Buffer.from(JSON.stringify({ model: 'claude-y' }), 'utf8');
  const ctx = modelProxy.decodeRequestBody(body, undefined, () => {});
  assert.equal(ctx.readable, true);
  assert.equal(ctx.json.model, 'claude-y');
});

test('decodeRequestBody: synthetic gzip body decodes and yields the model field', () => {
  // Real Claude Code traffic observed in Phase 0 was always identity-encoded — gzip was never
  // exercised by live traffic, so this synthetic body is the only thing proving the path works.
  const raw = JSON.stringify({ model: 'claude-gzip-test', messages: [] });
  const gzipped = zlib.gzipSync(Buffer.from(raw, 'utf8'));
  const ctx = modelProxy.decodeRequestBody(gzipped, 'gzip', () => {});
  assert.equal(ctx.readable, true);
  assert.equal(ctx.json.model, 'claude-gzip-test');
});

test('decodeRequestBody: x-gzip is accepted as an alias for gzip', () => {
  const raw = JSON.stringify({ model: 'claude-xgzip-test' });
  const gzipped = zlib.gzipSync(Buffer.from(raw, 'utf8'));
  const ctx = modelProxy.decodeRequestBody(gzipped, 'x-gzip', () => {});
  assert.equal(ctx.readable, true);
  assert.equal(ctx.json.model, 'claude-xgzip-test');
});

test('decodeRequestBody: synthetic deflate (zlib-wrapped) body decodes and yields the model field', () => {
  const raw = JSON.stringify({ model: 'claude-deflate-test' });
  const deflated = zlib.deflateSync(Buffer.from(raw, 'utf8'));
  const ctx = modelProxy.decodeRequestBody(deflated, 'deflate', () => {});
  assert.equal(ctx.readable, true);
  assert.equal(ctx.json.model, 'claude-deflate-test');
});

test('decodeRequestBody: raw deflate (no zlib wrapper) falls back to inflateRawSync', () => {
  // Some real-world senders emit raw DEFLATE (RFC1951) under the `deflate` label instead of
  // the zlib-wrapped format (RFC1950) that inflateSync expects — this is the fallback §12
  // item 4 calls for.
  const raw = JSON.stringify({ model: 'claude-raw-deflate-test' });
  const rawDeflated = zlib.deflateRawSync(Buffer.from(raw, 'utf8'));
  const ctx = modelProxy.decodeRequestBody(rawDeflated, 'deflate', () => {});
  assert.equal(ctx.readable, true);
  assert.equal(ctx.json.model, 'claude-raw-deflate-test');
});

test('decodeRequestBody: an undecodable gzip-labeled body is reported unreadable and logs a warning, without throwing', () => {
  const garbage = Buffer.from('not actually gzip data at all');
  const warnings = [];
  const ctx = modelProxy.decodeRequestBody(garbage, 'gzip', (...a) => warnings.push(a.join(' ')));
  assert.equal(ctx.readable, false);
  assert.equal(ctx.text, null);
  assert.ok(warnings.some(w => /failed to decode/i.test(w)));
});

test('decodeRequestBody: an unrecognized content-encoding (brotli) is reported unreadable and logs a warning — not guessed at', () => {
  const body = Buffer.from('whatever');
  const warnings = [];
  const ctx = modelProxy.decodeRequestBody(body, 'br', (...a) => warnings.push(a.join(' ')));
  assert.equal(ctx.readable, false);
  assert.ok(warnings.some(w => /unrecognized content-encoding/i.test(w)));
});

test('decodeRequestBody: zstd is also treated as undecodable rather than guessed at', () => {
  const body = Buffer.from('whatever');
  const ctx = modelProxy.decodeRequestBody(body, 'zstd', () => {});
  assert.equal(ctx.readable, false);
});

// ── isRoutablePath ───────────────────────────────────────────────────────────────────────

test('isRoutablePath: matches only POST /v1/messages and POST /v1/messages/count_tokens', () => {
  assert.equal(modelProxy.isRoutablePath('POST', '/v1/messages'), true);
  assert.equal(modelProxy.isRoutablePath('POST', '/v1/messages/count_tokens'), true);
  assert.equal(modelProxy.isRoutablePath('GET', '/v1/messages'), false);
  assert.equal(modelProxy.isRoutablePath('POST', '/v1/models'), false);
  assert.equal(modelProxy.isRoutablePath('POST', '/api/claude_cli/bootstrap'), false);
});

test('isRoutablePath: matches with a query string attached, comparing only the part before "?"', () => {
  assert.equal(modelProxy.isRoutablePath('POST', '/v1/messages?beta=true'), true);
  assert.equal(modelProxy.isRoutablePath('POST', '/v1/messages/count_tokens?x=1&y=2'), true);
  assert.equal(modelProxy.isRoutablePath('POST', '/v1/models?x=1'), false);
});

test('extractModel: malformed JSON returns null rather than throwing', () => {
  assert.equal(modelProxy.extractModel('{not json'), null);
});

test('extractModel: valid JSON without a model field returns null', () => {
  assert.equal(modelProxy.extractModel(JSON.stringify({ foo: 'bar' })), null);
});

// ── makeEmbeddedServer: content-length is set explicitly, body forwarded byte-for-byte ──
//
// Byte-faithful passthrough is Phase 1's invariant, but Phase 2 documents one exception (§8 /
// §12 item 7): a request whose body contains a proxy-issued thinking_state signature marker
// (`vmp1:...`) gets that marker stripped even on the passthrough path, because Anthropic
// rejects thinking blocks carrying our marker instead of its own signature. That stripping is
// NOT implemented in this file — it's lib/modelProxyRoute.js's job (marker scan ahead of
// forwardToAnthropic) — so every test below still asserts unconditional byte-for-byte
// forwarding, which remains correct for the only case this file can produce: no marker present.
// The restated invariant is "byte-faithful unless a vmp1: marker is present", and the marker
// case belongs in test/modelProxyRoute.test.js, not here.

test('embedded server (no proxy-issued signature marker present — the only case this file handles): sets content-length explicitly from the buffered body (not deleted/chunked), forwards original bytes untouched', async () => {
  const rawBody = Buffer.from(JSON.stringify({ model: 'claude-content-length-test' }), 'utf8');
  let capturedOptions = null;
  let capturedEndArg = null;

  const fakeHttpsRequestFn = (options, resCallback) => {
    capturedOptions = options;
    // minimal fake ClientRequest / IncomingMessage pair
    const { EventEmitter } = require('events');
    const fakeRes = new EventEmitter();
    fakeRes.statusCode = 200;
    fakeRes.headers = { 'content-type': 'application/json' };
    process.nextTick(() => {
      resCallback(fakeRes);
      fakeRes.emit('data', Buffer.from('{"ok":true}'));
      fakeRes.emit('end');
    });
    return {
      on() {},
      end(arg) { capturedEndArg = arg; },
    };
  };

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: () => {},
  });

  await new Promise((resolve) => {
    embedded.listen(0, '127.0.0.1', resolve);
  });
  const port = embedded.address().port;

  await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/messages',
      headers: {
        host: 'api.anthropic.com',
        'content-type': 'application/json',
        'content-length': String(rawBody.length),
      },
    }, (res) => {
      res.on('data', () => {});
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end(rawBody);
  });

  embedded.close();

  assert.equal(capturedOptions.headers['content-length'], String(rawBody.length));
  assert.ok(Buffer.isBuffer(capturedEndArg));
  assert.ok(capturedEndArg.equals(rawBody), 'original bytes must be forwarded untouched');
});

test('embedded server: onRequest hook receives method/path/model/bodyBytes', async () => {
  const rawBody = Buffer.from(JSON.stringify({ model: 'claude-hook-test' }), 'utf8');
  const seen = [];
  const fakeHttpsRequestFn = (_options, resCallback) => {
    const { EventEmitter } = require('events');
    const fakeRes = new EventEmitter();
    fakeRes.statusCode = 200;
    fakeRes.headers = {};
    process.nextTick(() => { resCallback(fakeRes); fakeRes.emit('end'); });
    return { on() {}, end() {} };
  };

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: () => {},
    onRequest: (info) => seen.push(info),
  });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-length': String(rawBody.length) },
    }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', reject);
    req.end(rawBody);
  });
  embedded.close();

  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].path, '/v1/messages');
  assert.equal(seen[0].model, 'claude-hook-test');
  assert.equal(seen[0].bodyBytes, rawBody.length);
});

// ── observation hooks are wrapped in try/catch (regression test) ───────────────────────────
// This is a live bug, not a hypothetical: a throwing onRequest used to escape the
// req.on('end') handler as an uncaught exception and kill the proxy process. §12 item 3.

test('regression: a throwing onRequest does not take down the server, and the request still completes', async () => {
  const rawBody = Buffer.from(JSON.stringify({ model: 'claude-crash-test' }), 'utf8');
  const fakeHttpsRequestFn = (_options, resCallback) => {
    const { EventEmitter } = require('events');
    const fakeRes = new EventEmitter();
    fakeRes.statusCode = 200;
    fakeRes.headers = {};
    process.nextTick(() => { resCallback(fakeRes); fakeRes.emit('data', Buffer.from('ok')); fakeRes.emit('end'); });
    return { on() {}, end() {} };
  };
  const warnings = [];

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: (...a) => warnings.push(a.join(' ')),
    onRequest: () => { throw new Error('boom from onRequest'); },
  });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  const status = await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-length': String(rawBody.length) },
    }, (res) => { res.on('data', () => {}); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(rawBody);
  });

  // Server is still alive: prove it by making a second, independent request on it.
  const secondStatus = await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-length': String(rawBody.length) },
    }, (res) => { res.on('data', () => {}); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(rawBody);
  });

  embedded.close();

  assert.equal(status, 200, 'the request that triggered the throwing hook must still complete');
  assert.equal(secondStatus, 200, 'the server process/embedded server must still be serving requests');
  assert.ok(warnings.some(w => /onRequest hook threw/i.test(w)));
});

test('regression: a throwing onResponse does not take down the server', async () => {
  const rawBody = Buffer.from(JSON.stringify({ model: 'claude-crash-test-2' }), 'utf8');
  const fakeHttpsRequestFn = (_options, resCallback) => {
    const { EventEmitter } = require('events');
    const fakeRes = new EventEmitter();
    fakeRes.statusCode = 200;
    fakeRes.headers = {};
    process.nextTick(() => { resCallback(fakeRes); fakeRes.emit('data', Buffer.from('ok')); fakeRes.emit('end'); });
    return { on() {}, end() {} };
  };
  const warnings = [];

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: (...a) => warnings.push(a.join(' ')),
    onResponse: () => { throw new Error('boom from onResponse'); },
  });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  const status = await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-length': String(rawBody.length) },
    }, (res) => { res.on('data', () => {}); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(rawBody);
  });

  embedded.close();
  assert.equal(status, 200);
  assert.ok(warnings.some(w => /onResponse hook threw/i.test(w)));
});

// ── maxRequestBody: 64 MiB (overridable for tests) ─────────────────────────────────────────

test('maxRequestBody: a raw body over the limit gets 413 invalid_request_error, and upstream is never contacted', async () => {
  let upstreamCalled = false;
  const fakeHttpsRequestFn = () => {
    upstreamCalled = true;
    return { on() {}, end() {} };
  };

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: () => {},
    maxRequestBody: 16, // tiny, for a fast test
  });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  const oversizedBody = Buffer.alloc(1024, 'x');
  const { status, text } = await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-length': String(oversizedBody.length) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: buf }));
    });
    req.on('error', reject);
    req.end(oversizedBody);
  });

  embedded.close();

  assert.equal(status, 413);
  const parsed = JSON.parse(text);
  assert.equal(parsed.error.type, 'invalid_request_error');
  assert.match(parsed.error.message, /\[void model-proxy\]/);
  assert.equal(upstreamCalled, false, 'an oversized request has no bytes to forward — it must not pass through');
});

test('maxRequestBody: a decoded (decompressed) body over the limit also gets 413, even though the raw wire body is small', async () => {
  let upstreamCalled = false;
  const fakeHttpsRequestFn = () => {
    upstreamCalled = true;
    return { on() {}, end() {} };
  };

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: () => {},
    maxRequestBody: 16,
  });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  // A highly compressible payload: small on the wire, large once inflated.
  const big = JSON.stringify({ model: 'claude-x', padding: 'a'.repeat(10000) });
  const gzipped = zlib.gzipSync(Buffer.from(big, 'utf8'));
  assert.ok(gzipped.length > 16, 'sanity: keep the raw body itself over the tiny test limit is fine, decode check is what we test');

  const { status, text } = await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-encoding': 'gzip', 'content-length': String(gzipped.length) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: buf }));
    });
    req.on('error', reject);
    req.end(gzipped);
  });

  embedded.close();

  assert.equal(status, 413);
  assert.equal(JSON.parse(text).error.type, 'invalid_request_error');
  assert.equal(upstreamCalled, false);
});

// ── routing seam: injectable `route` hook (§12 item 1) ─────────────────────────────────────

test('route hook: default route never handles anything — every request still reaches forwardToAnthropic (Phase 1 behavior preserved)', async () => {
  const rawBody = Buffer.from(JSON.stringify({ model: 'claude-passthrough-default' }), 'utf8');
  let upstreamCalled = false;
  const fakeHttpsRequestFn = (_options, resCallback) => {
    upstreamCalled = true;
    const { EventEmitter } = require('events');
    const fakeRes = new EventEmitter();
    fakeRes.statusCode = 200;
    fakeRes.headers = {};
    process.nextTick(() => { resCallback(fakeRes); fakeRes.emit('end'); });
    return { on() {}, end() {} };
  };

  const embedded = modelProxy.makeEmbeddedServer({ httpsRequestFn: fakeHttpsRequestFn, log: () => {} });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-length': String(rawBody.length) },
    }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', reject);
    req.end(rawBody);
  });

  embedded.close();
  assert.equal(upstreamCalled, true);
});

test('route hook: when it declares a request handled, forwardToAnthropic (and thus the upstream) is never reached', async () => {
  let upstreamCalled = false;
  const fakeHttpsRequestFn = () => { upstreamCalled = true; return { on() {}, end() {} }; };
  const rawBody = Buffer.from(JSON.stringify({ model: 'fake-model-1' }), 'utf8');

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: () => {},
    route: async ({ res }) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ handled: 'by-route' }));
      return true;
    },
  });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  const text = await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-length': String(rawBody.length) },
    }, (res) => { let buf = ''; res.on('data', (c) => { buf += c; }); res.on('end', () => resolve(buf)); });
    req.on('error', reject);
    req.end(rawBody);
  });

  embedded.close();
  assert.deepEqual(JSON.parse(text), { handled: 'by-route' });
  assert.equal(upstreamCalled, false);
});

test('route hook: is never consulted for a non-routable path — request passes straight through', async () => {
  let routeCalled = false;
  let upstreamCalled = false;
  const fakeHttpsRequestFn = (_options, resCallback) => {
    upstreamCalled = true;
    const { EventEmitter } = require('events');
    const fakeRes = new EventEmitter();
    fakeRes.statusCode = 200;
    fakeRes.headers = {};
    process.nextTick(() => { resCallback(fakeRes); fakeRes.emit('end'); });
    return { on() {}, end() {} };
  };

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: () => {},
    route: async () => { routeCalled = true; return false; },
  });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  await new Promise((resolve, reject) => {
    // GET /v1/models is not one of the two routable paths.
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'GET', path: '/v1/models',
      headers: { host: 'api.anthropic.com' },
    }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', reject);
    req.end();
  });

  embedded.close();
  assert.equal(routeCalled, false, 'route must not be consulted for a non-routable path');
  assert.equal(upstreamCalled, true, 'a non-routable path still passes through to forwardToAnthropic');
});

test('route hook: a throwing route hook answers 500 api_error and never reaches the upstream (fail-closed, §7)', async () => {
  let upstreamCalled = false;
  const fakeHttpsRequestFn = () => { upstreamCalled = true; return { on() {}, end() {} }; };
  const rawBody = Buffer.from(JSON.stringify({ model: 'fake-model-1' }), 'utf8');

  const embedded = modelProxy.makeEmbeddedServer({
    httpsRequestFn: fakeHttpsRequestFn,
    log: () => {},
    route: async () => { throw new Error('adapter registry blew up'); },
  });
  await new Promise((resolve) => embedded.listen(0, '127.0.0.1', resolve));
  const port = embedded.address().port;

  const { status, text } = await new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { host: 'api.anthropic.com', 'content-length': String(rawBody.length) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: buf }));
    });
    req.on('error', reject);
    req.end(rawBody);
  });

  embedded.close();
  assert.equal(status, 500);
  assert.equal(JSON.parse(text).error.type, 'api_error');
  assert.equal(upstreamCalled, false, 'a route failure must never fall open to Anthropic passthrough');
});

// ── full end-to-end: CONNECT -> TLS intercept -> local https stand-in, and blind tunnel ──

function startStandInHttpsServer() {
  // A local https server standing in for the "real" upstream, so intercept tests never touch
  // the actual internet. Self-signed — the proxy's outbound request uses
  // upstreamTlsOptions:{rejectUnauthorized:false} to accept it, exactly as a test double should.
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 3600e3);
  cert.validity.notAfter = new Date(Date.now() + 3600e3);
  cert.setSubject([{ name: 'commonName', value: 'upstream.test' }]);
  cert.setIssuer([{ name: 'commonName', value: 'upstream.test' }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const server = https.createServer({
    cert: forge.pki.certificateToPem(cert),
    key: forge.pki.privateKeyToPem(keys.privateKey),
  }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: body.length, path: req.url }));
    });
  });
  return server;
}

test('full stack: CONNECT to an intercepted host is decrypted, model is extracted, and the response round-trips', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-e2e-ca-'));
  const upstream = startStandInHttpsServer();
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const requestsSeen = [];
  const { front, ca } = modelProxy.createProxy({
    hosts: ['intercept.test'],
    caDir: dir,
    upstreamPort,
    upstreamHostname: '127.0.0.1', // stand-in server has no real DNS entry for intercept.test
    upstreamTlsOptions: { rejectUnauthorized: false },
    log: () => {},
    onRequest: (info, log) => { requestsSeen.push(info); modelProxy.defaultOnRequest(info, log); },
  });

  await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
  const proxyPort = front.address().port;

  // Manual CONNECT handshake (mirrors a real HTTPS_PROXY client).
  const clientSocket = net.connect(proxyPort, '127.0.0.1');
  await new Promise((resolve, reject) => {
    clientSocket.once('connect', () => {
      clientSocket.write('CONNECT intercept.test:443 HTTP/1.1\r\nHost: intercept.test:443\r\n\r\n');
    });
    clientSocket.once('data', (chunk) => {
      assert.ok(chunk.toString('utf8').startsWith('HTTP/1.1 200'));
      resolve();
    });
    clientSocket.once('error', reject);
  });

  const tlsSocket = tls.connect({
    socket: clientSocket,
    ca: ca.caCertPem,
    servername: 'intercept.test',
  });
  await new Promise((resolve, reject) => {
    tlsSocket.once('secureConnect', () => {
      assert.equal(tlsSocket.authorized, true, 'client must trust the served leaf via ca.crt, with no root in the chain');
      resolve();
    });
    tlsSocket.once('error', reject);
  });

  const payload = JSON.stringify({ model: 'claude-e2e-test', messages: [{ role: 'user', content: 'hi' }] });
  const responseText = await new Promise((resolve, reject) => {
    let buf = '';
    tlsSocket.on('data', (chunk) => { buf += chunk.toString('utf8'); });
    tlsSocket.on('end', () => resolve(buf));
    tlsSocket.on('error', reject);
    tlsSocket.write(
      `POST /v1/messages HTTP/1.1\r\nHost: intercept.test\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`
    );
  });

  assert.match(responseText, /"received":\d+/);
  assert.equal(requestsSeen.length, 1);
  assert.equal(requestsSeen[0].model, 'claude-e2e-test');

  front.close();
  upstream.close();
});

test('full stack: CONNECT to a non-intercepted host is a blind, untouched TCP tunnel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-e2e-ca-blind-'));

  // A plain TCP echo server standing in for an arbitrary non-intercepted destination.
  const echoServer = net.createServer((sock) => { sock.pipe(sock); });
  await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
  const echoPort = echoServer.address().port;

  const { front } = modelProxy.createProxy({
    hosts: ['intercept.test'], // 'blind.test' below is deliberately NOT in this set
    caDir: dir,
    log: () => {},
  });
  await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
  const proxyPort = front.address().port;

  const clientSocket = net.connect(proxyPort, '127.0.0.1');
  await new Promise((resolve, reject) => {
    clientSocket.once('connect', () => {
      // Target host:port encodes the REAL echo server's port so the blind tunnel actually
      // reaches it — the proxy never inspects or rewrites CONNECT targets it doesn't intercept.
      clientSocket.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
    });
    clientSocket.once('data', (chunk) => {
      assert.ok(chunk.toString('utf8').startsWith('HTTP/1.1 200'));
      resolve();
    });
    clientSocket.once('error', reject);
  });

  const echoed = await new Promise((resolve, reject) => {
    const probe = Buffer.from('raw bytes, completely untouched\n');
    let received = Buffer.alloc(0);
    clientSocket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= probe.length) resolve(received);
    });
    clientSocket.on('error', reject);
    clientSocket.write(probe);
  });

  assert.equal(echoed.toString('utf8'), 'raw bytes, completely untouched\n');

  clientSocket.end();
  front.close();
  echoServer.close();
});
