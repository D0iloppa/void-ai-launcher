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

// ── decodeForInspection / extractModel ──────────────────────────────────────────────────

test('decodeForInspection: identity passthrough decodes as plain utf8', () => {
  const body = Buffer.from(JSON.stringify({ model: 'claude-x' }), 'utf8');
  const decoded = modelProxy.decodeForInspection(body, 'identity', () => {});
  assert.equal(modelProxy.extractModel(decoded), 'claude-x');
});

test('decodeForInspection: no content-encoding header defaults to identity', () => {
  const body = Buffer.from(JSON.stringify({ model: 'claude-y' }), 'utf8');
  const decoded = modelProxy.decodeForInspection(body, undefined, () => {});
  assert.equal(modelProxy.extractModel(decoded), 'claude-y');
});

test('decodeForInspection: synthetic gzip body decodes and yields the model field', () => {
  // Real Claude Code traffic observed in Phase 0 was always identity-encoded — gzip was never
  // exercised by live traffic, so this synthetic body is the only thing proving the path works.
  const raw = JSON.stringify({ model: 'claude-gzip-test', messages: [] });
  const gzipped = zlib.gzipSync(Buffer.from(raw, 'utf8'));
  const decoded = modelProxy.decodeForInspection(gzipped, 'gzip', () => {});
  assert.equal(modelProxy.extractModel(decoded), 'claude-gzip-test');
});

test('decodeForInspection: synthetic deflate body decodes and yields the model field', () => {
  const raw = JSON.stringify({ model: 'claude-deflate-test' });
  const deflated = zlib.deflateSync(Buffer.from(raw, 'utf8'));
  const decoded = modelProxy.decodeForInspection(deflated, 'deflate', () => {});
  assert.equal(modelProxy.extractModel(decoded), 'claude-deflate-test');
});

test('decodeForInspection: an undecodable gzip-labeled body returns null and logs a warning, without throwing', () => {
  const garbage = Buffer.from('not actually gzip data at all');
  const warnings = [];
  const decoded = modelProxy.decodeForInspection(garbage, 'gzip', (...a) => warnings.push(a.join(' ')));
  assert.equal(decoded, null);
  assert.ok(warnings.some(w => /failed to decode/i.test(w)));
});

test('decodeForInspection: an unrecognized content-encoding returns null and logs a warning', () => {
  const body = Buffer.from('whatever');
  const warnings = [];
  const decoded = modelProxy.decodeForInspection(body, 'br', (...a) => warnings.push(a.join(' ')));
  assert.equal(decoded, null);
  assert.ok(warnings.some(w => /unrecognized content-encoding/i.test(w)));
});

test('extractModel: malformed JSON returns null rather than throwing', () => {
  assert.equal(modelProxy.extractModel('{not json'), null);
});

test('extractModel: valid JSON without a model field returns null', () => {
  assert.equal(modelProxy.extractModel(JSON.stringify({ foo: 'bar' })), null);
});

// ── makeEmbeddedServer: content-length is set explicitly, body forwarded byte-for-byte ──

test('embedded server: sets content-length explicitly from the buffered body (not deleted/chunked), forwards original bytes untouched', async () => {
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
