'use strict';

/*
 * model-proxy — transparent passthrough CONNECT proxy for a configurable set of hosts,
 * defaulting to just api.anthropic.com. Phase 1 of the model-proxy layer: it OBSERVES and
 * logs only (via the onRequest/onResponse hooks below) — no routing, no translation, no
 * provider adapters. That is Phase 2+.
 *
 * Direct product-code descendant of the proven-working _spike/model-proxy-poc.js: a CONNECT
 * front door on loopback, blind bidirectional TCP tunnels for every non-intercepted target,
 * and — for intercepted targets only — TLS termination with a locally-minted leaf cert
 * (lib/modelProxyCa.js) followed by an embedded http.Server doing real HTTP/1.1 parsing on
 * the now-decrypted socket (`embeddedServer.emit('connection', tlsSocket)`, same trick as the
 * spike, so we get keep-alive/chunked parsing for free instead of hand-rolling it).
 *
 * Differences from the spike (Phase 1 hardening):
 *   - CA material persists across restarts (lib/modelProxyCa.js's ensureCa) instead of being
 *     re-minted on every launch.
 *   - Upstream Content-Length is set EXPLICITLY from the buffered body's byte length instead
 *     of being deleted (which made Node send the upstream request chunked — different framing
 *     than what the client sent). The client's original bytes and Content-Encoding are always
 *     forwarded untouched; decoding is for inspection only.
 *   - The per-connection host to intercept is read from the CONNECT target itself (multiple
 *     hosts share one embedded server; each intercepted TLS connection carries its own
 *     original Host header through to the upstream request).
 *   - An injectable onRequest/onResponse observation hook, defaulted to a logger, is the
 *     actual payload of this phase and what Phase 2+ / usageMeter.js will consume later.
 */

const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const path = require('path');
const { storageDir } = require('./storage');
const { ensureCa } = require('./modelProxyCa');

const DEFAULT_PORT = 8788;
const DEFAULT_HOSTS = ['api.anthropic.com'];

function portFromEnv() {
  const raw = process.env.VOID_MODEL_PROXY_PORT;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_PORT;
}

function pidFilePath() {
  return path.join(storageDir(), 'model-proxy.pid');
}

function logFilePath() {
  return path.join(storageDir(), 'model-proxy.log');
}

function defaultLog(...args) {
  console.error('[model-proxy]', ...args);
}

// Pure routing decision — kept standalone so it's unit-testable without any socket at all.
function isInterceptedHost(host, hosts = DEFAULT_HOSTS) {
  return hosts.includes(host);
}

// ── body inspection only — never mutates what actually gets forwarded ──────────────────────
function decodeForInspection(rawBody, contentEncoding, log = defaultLog) {
  try {
    if (!contentEncoding || contentEncoding === 'identity') return rawBody.toString('utf8');
    if (contentEncoding.includes('gzip')) return zlib.gunzipSync(rawBody).toString('utf8');
    if (contentEncoding.includes('deflate')) return zlib.inflateSync(rawBody).toString('utf8');
    log(`WARN: unrecognized content-encoding="${contentEncoding}" — cannot decode for inspection, forwarding byte-for-byte regardless`);
    return null;
  } catch (e) {
    log(`WARN: failed to decode body for inspection (content-encoding="${contentEncoding}"): ${e.message} — forwarding byte-for-byte regardless`);
    return null;
  }
}

function extractModel(bodyText) {
  try {
    const obj = JSON.parse(bodyText);
    return obj && obj.model ? obj.model : null;
  } catch {
    return null;
  }
}

function defaultOnRequest(info, log = defaultLog) {
  const modelDisplay = info.bodyBytes === 0
    ? '(no body)'
    : (info.model === null ? 'WARN_COULD_NOT_DECODE_BODY' : (info.model || '(no model field)'));
  log(`INTERCEPT ${info.method} ${info.path} content-encoding=${info.contentEncoding} body_bytes=${info.bodyBytes} model=${modelDisplay}`);
}

function defaultOnResponse(info, log = defaultLog) {
  log(`INTERCEPT response status=${info.status} firstByteMs=${info.firstByteMs}`);
}

// ── blind tunnel for everything except intercepted hosts ───────────────────────────────────
// Bytes flow untouched in both directions; nothing here is decrypted or logged beyond the
// target name — this is what keeps unrelated HTTPS traffic safe from inspection.
function blindTunnel(clientSocket, host, port, { netConnect = net.connect, log = defaultLog } = {}) {
  const upstream = netConnect(port, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', (err) => {
    log('TUNNEL upstream error', host, err.message);
    try { clientSocket.end(); } catch {}
  });
  clientSocket.on('error', () => { try { upstream.end(); } catch {} });
}

/*
 * The already-TLS-wrapped socket is handed directly to a reused http.Server's internal
 * connection handling (server.emit('connection', ..)) so real HTTP/1.1 parsing (chunked
 * bodies, keep-alive, etc.) is done by the stdlib instead of a hand-rolled parser.
 */
function makeEmbeddedServer({
  onRequest = defaultOnRequest,
  onResponse = defaultOnResponse,
  log = defaultLog,
  httpsRequestFn = https.request,
  upstreamPort = 443,
  upstreamTlsOptions = {},
  // Real production DNS resolution (e.g. api.anthropic.com) always uses the per-request Host
  // header's hostname — this override exists purely so tests can point the outbound TCP
  // connection at a local stand-in server (e.g. '127.0.0.1') while keeping a fake Host header
  // for routing/SNI on the way there; it is never set in production use.
  upstreamHostname = null,
} = {}) {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const contentEncoding = req.headers['content-encoding'] || 'identity';
      let model = null;
      if (rawBody.length > 0) {
        const decoded = decodeForInspection(rawBody, contentEncoding, log);
        model = decoded === null ? null : extractModel(decoded);
      }

      onRequest({
        method: req.method,
        path: req.url,
        headers: req.headers,
        contentEncoding,
        bodyBytes: rawBody.length,
        model,
      }, log);

      // Forward the ORIGINAL bytes + ORIGINAL Content-Encoding untouched — decoding above only
      // produced an inspection copy. Content-Length is set EXPLICITLY from the buffered body's
      // byte length (not deleted) so the upstream request keeps the client's original framing
      // instead of Node silently switching it to chunked transfer-encoding.
      const upstreamHost = (req.headers.host || '').split(':')[0];
      const upstreamHeaders = { ...req.headers, host: upstreamHost };
      upstreamHeaders['content-length'] = String(rawBody.length);

      const upstreamReq = httpsRequestFn({
        hostname: upstreamHostname || upstreamHost,
        port: upstreamPort,
        method: req.method,
        path: req.url,
        headers: upstreamHeaders,
        ...upstreamTlsOptions,
      }, (upstreamRes) => {
        // No buffering, no transform: flush headers immediately and pipe chunks through as
        // they arrive — required for SSE to actually stream instead of arriving as one lump.
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        const t0 = Date.now();
        let reported = false;
        const report = () => {
          if (reported) return;
          reported = true;
          onResponse({ status: upstreamRes.statusCode, headers: upstreamRes.headers, firstByteMs: Date.now() - t0 }, log);
        };
        upstreamRes.on('data', (chunk) => { report(); res.write(chunk); });
        upstreamRes.on('end', () => { report(); res.end(); });
      });
      upstreamReq.on('error', (err) => {
        log('INTERCEPT upstream error:', err.message);
        try { res.destroy(); } catch {}
      });
      upstreamReq.end(rawBody);
    });
  });
}

function interceptConnection(clientSocket, caBundle, embeddedServer, { log = defaultLog } = {}) {
  clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  const tlsSocket = new tls.TLSSocket(clientSocket, {
    isServer: true,
    cert: caBundle.leafCertPem, // leaf ONLY — the root is never presented in the handshake
    key: caBundle.leafKeyPem,
    ALPNProtocols: ['http/1.1'],
    minVersion: 'TLSv1.2',
  });
  tlsSocket.on('error', (err) => log('TLS error on intercepted conn:', err.message));
  tlsSocket.once('secure', () => {
    embeddedServer.emit('connection', tlsSocket);
  });
}

/*
 * createProxy — builds (but does not .listen()) the CONNECT front door. Returns
 * { front, embeddedServer, ca } so the caller controls bind/close/lifecycle (mirrors how
 * lib/voidDaemon.js keeps process-model concerns like listen/signals out of the pure module
 * and into launcher.js's orchestration).
 */
function createProxy({
  hosts = DEFAULT_HOSTS,
  onRequest = defaultOnRequest,
  onResponse = defaultOnResponse,
  log = defaultLog,
  netConnect = net.connect,
  httpsRequestFn = https.request,
  upstreamPort = 443,
  upstreamTlsOptions = {},
  upstreamHostname,
  caDir,
  fsImpl,
  now,
} = {}) {
  const ca = ensureCa({ hosts, dir: caDir, fsImpl, now });
  const embeddedServer = makeEmbeddedServer({ onRequest, onResponse, log, httpsRequestFn, upstreamPort, upstreamTlsOptions, upstreamHostname });

  const front = http.createServer((_req, res) => {
    res.writeHead(400);
    res.end('CONNECT-only proxy (void model-proxy)\n');
  });

  front.on('connect', (req, clientSocket) => {
    const [host, portStr] = req.url.split(':');
    const port = Number(portStr) || 443;
    if (isInterceptedHost(host, hosts)) {
      log(`CONNECT ${host}:${port} -> INTERCEPTING`);
      interceptConnection(clientSocket, ca, embeddedServer, { log });
    } else {
      log(`CONNECT ${host}:${port} -> blind tunnel (untouched)`);
      blindTunnel(clientSocket, host, port, { netConnect, log });
    }
  });

  return { front, embeddedServer, ca, hosts };
}

module.exports = {
  DEFAULT_PORT,
  DEFAULT_HOSTS,
  portFromEnv,
  pidFilePath,
  logFilePath,
  isInterceptedHost,
  decodeForInspection,
  extractModel,
  blindTunnel,
  makeEmbeddedServer,
  interceptConnection,
  createProxy,
  defaultOnRequest,
  defaultOnResponse,
  defaultLog,
};
