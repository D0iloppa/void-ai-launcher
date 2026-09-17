'use strict';

/*
 * model-proxy — transparent passthrough CONNECT proxy for a configurable set of hosts,
 * defaulting to just api.anthropic.com.
 *
 * Phase 1 of the model-proxy layer: OBSERVE and log only (via the onRequest/onResponse hooks
 * below) — no routing, no translation, no provider adapters.
 *
 * Phase 2 (this revision) opens the routing SEAM without changing Phase 1 behavior: an
 * injectable `route` hook is consulted for the two Anthropic Messages endpoints
 * (`POST /v1/messages`, `POST /v1/messages/count_tokens`) before falling through to
 * `forwardToAnthropic`. The default `route` never handles anything, so every request still
 * ends up in `forwardToAnthropic` exactly as it did in Phase 1 — byte-faithful passthrough,
 * unless a proxy-issued signature marker (`vmp1:...`, see docs/model-proxy-adapter-design.md
 * §8) is present in the request body. That stripping is NOT implemented here — it belongs to
 * lib/modelProxyRoute.js (a sibling deliverable) — this file only keeps the invariant honestly
 * worded and the seam clean for it to hook into.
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
 *     forwarded untouched on the passthrough path; decoding is only for inspection/routing.
 *   - The per-connection host to intercept is read from the CONNECT target itself (multiple
 *     hosts share one embedded server; each intercepted TLS connection carries its own
 *     original Host header through to the upstream request).
 *   - An injectable onRequest/onResponse observation hook, defaulted to a logger, is the
 *     actual payload of Phase 1 and what Phase 2+ / usageMeter.js consume. These are
 *     observation-only (never routing) and are wrapped in try/catch (Phase 2): a throwing hook
 *     used to escape the req.on('end') handler as an uncaught exception and kill the proxy
 *     process. This is exactly the class of hook CLAUDE.md's fail-open philosophy covers —
 *     catch, warn, carry on. That philosophy does NOT extend to the routing path below, which
 *     is fail-closed per the design doc §7 (a throwing `route` cannot be silently swallowed
 *     into an accidental Anthropic passthrough of a request the user aimed at another model).
 *   - An injectable `route` hook (Phase 2) is consulted, only for the two Anthropic Messages
 *     paths, before forwardToAnthropic. Default: always declines (`async () => false`).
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

// Applied to both the raw (wire) bytes and the decoded bytes (§12 item 5 / §7 of the design
// doc). A request whose buffering we refuse has no bytes to forward, so oversized requests get
// a 413 rather than being rescued as a passthrough.
const MAX_REQUEST_BODY = 64 * 1024 * 1024; // 64 MiB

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

// Only these two paths, and only for POST, are routing targets (§12 item 6). Everything else
// on an intercepted host — including Phase 4's future /api/claude_cli/bootstrap — stays
// passthrough. Compare only the part of req.url before '?'.
function isRoutablePath(method, url) {
  if (method !== 'POST') return false;
  const pathname = (url || '').split('?')[0];
  return pathname === '/v1/messages' || pathname === '/v1/messages/count_tokens';
}

/*
 * decodeRequestBody — parses the request body ONCE into a shared context used by both the
 * routing decision and (later) provider adapters, instead of decoding to a string and having
 * extractModel() re-parse it (Phase 1's approach). Renamed from decodeForInspection because
 * decoding is no longer inspection-only — routing decisions depend on it (§12 item 4).
 *
 * Never mutates what actually gets forwarded on the passthrough path — forwardToAnthropic
 * always sends the original, untouched rawBody.
 *
 * Accepts `x-gzip` as an alias for `gzip` (substring match already covers it). For `deflate`,
 * falls back to inflateRawSync when inflateSync (zlib-wrapped, RFC1950) fails, since some
 * real-world senders emit raw DEFLATE (RFC1951) under the `deflate` label. Brotli/zstd are
 * deliberately NOT guessed at — they aren't decoded, just reported as undecodable.
 *
 * @returns {{ raw: Buffer, text: string|null, json: object|null, encoding: string, readable: boolean }}
 */
function decodeRequestBody(rawBody, contentEncoding, log = defaultLog) {
  const encoding = (contentEncoding || 'identity').toLowerCase();
  const ctx = { raw: rawBody, text: null, json: null, encoding, readable: false };
  try {
    let text;
    if (encoding === 'identity') {
      text = rawBody.toString('utf8');
    } else if (encoding.includes('gzip')) {
      // .includes('gzip') already matches the 'x-gzip' alias — no separate branch needed.
      text = zlib.gunzipSync(rawBody).toString('utf8');
    } else if (encoding.includes('deflate')) {
      try {
        text = zlib.inflateSync(rawBody).toString('utf8');
      } catch {
        text = zlib.inflateRawSync(rawBody).toString('utf8');
      }
    } else {
      log(`WARN: unrecognized content-encoding="${contentEncoding}" — cannot decode body, forwarding byte-for-byte regardless`);
      return ctx;
    }
    ctx.text = text;
    ctx.readable = true;
    try {
      ctx.json = JSON.parse(text);
    } catch {
      ctx.json = null;
    }
    return ctx;
  } catch (e) {
    log(`WARN: failed to decode body (content-encoding="${contentEncoding}"): ${e.message} — forwarding byte-for-byte regardless`);
    return ctx;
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

// Phase 2 default: the routing seam exists, but nothing is wired to it yet — every request
// falls through to forwardToAnthropic exactly as it did in Phase 1. Real routing (registry
// resolution + adapter dispatch + IR serialization) lives in lib/modelProxyRoute.js, a sibling
// deliverable this file does not import.
async function defaultRoute() {
  return false;
}

function writeErrorEnvelope(res, status, type, message) {
  try {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type, message: `[void model-proxy] ${message}` } }));
  } catch {
    // res may already be gone (client disconnected) — nothing more we can do.
  }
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
 * forwardToAnthropic — the upstream forwarding half of the request handler, extracted (§12
 * item 1) so a `route` hook can be inserted before it. Sends the client's ORIGINAL bytes +
 * ORIGINAL Content-Encoding untouched — any decoding done earlier was only for
 * inspection/routing. Content-Length is set EXPLICITLY from the buffered body's byte length
 * (not deleted) so the upstream request keeps the client's original framing instead of Node
 * silently switching it to chunked transfer-encoding.
 *
 * Note (§12 item 8): this builds upstreamHeaders by copying the client's request headers
 * wholesale — correct ONLY because this is the byte-faithful passthrough path talking back to
 * the same host the client addressed. The (future, lib/modelProxyRoute.js-owned) adapter path
 * must NOT reuse these copied client headers for its responses — it builds its own minimal
 * response headers (content-type only, no accept-encoding echo, since we never re-compress),
 * because the client's headers (including Anthropic auth) were never meant to reach a
 * third-party provider (§4).
 */
function forwardToAnthropic({
  req,
  res,
  rawBody,
  log = defaultLog,
  httpsRequestFn = https.request,
  upstreamPort = 443,
  upstreamTlsOptions = {},
  upstreamHostname = null,
  onResponse = defaultOnResponse,
}) {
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
    // No buffering, no transform: flush headers immediately and pipe chunks through as they
    // arrive — required for SSE to actually stream instead of arriving as one lump.
    //
    // Timing note (§12 item 9): passthrough writes res.writeHead on the UPSTREAM'S FIRST BYTE
    // (right here, synchronously on connection). The (future) adapter path defers writeHead to
    // the first IR event instead — same shape (headers go out exactly once, before any body
    // bytes), different trigger (upstream bytes vs. a normalized IR event), because an adapter
    // response has no "upstream bytes" of its own until the serializer produces them.
    res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
    const t0 = Date.now();
    let reported = false;
    const report = () => {
      if (reported) return;
      reported = true;
      try {
        onResponse({ status: upstreamRes.statusCode, headers: upstreamRes.headers, firstByteMs: Date.now() - t0 }, log);
      } catch (e) {
        log(`WARN: onResponse hook threw: ${e.message} — observation only, request unaffected`);
      }
    };
    upstreamRes.on('data', (chunk) => { report(); res.write(chunk); });
    upstreamRes.on('end', () => { report(); res.end(); });
  });
  upstreamReq.on('error', (err) => {
    log('INTERCEPT upstream error:', err.message);
    try { res.destroy(); } catch {}
  });
  upstreamReq.end(rawBody);
}

/*
 * The already-TLS-wrapped socket is handed directly to a reused http.Server's internal
 * connection handling (server.emit('connection', ..)) so real HTTP/1.1 parsing (chunked
 * bodies, keep-alive, etc.) is done by the stdlib instead of a hand-rolled parser.
 */
function makeEmbeddedServer({
  onRequest = defaultOnRequest,
  onResponse = defaultOnResponse,
  route = defaultRoute,
  log = defaultLog,
  httpsRequestFn = https.request,
  upstreamPort = 443,
  upstreamTlsOptions = {},
  // Real production DNS resolution (e.g. api.anthropic.com) always uses the per-request Host
  // header's hostname — this override exists purely so tests can point the outbound TCP
  // connection at a local stand-in server (e.g. '127.0.0.1') while keeping a fake Host header
  // for routing/SNI on the way there; it is never set in production use.
  upstreamHostname = null,
  maxRequestBody = MAX_REQUEST_BODY,
} = {}) {
  return http.createServer((req, res) => {
    const chunks = [];
    let total = 0;
    let oversized = false;

    req.on('data', (chunk) => {
      if (oversized) return;
      total += chunk.length;
      if (total > maxRequestBody) {
        oversized = true;
        chunks.length = 0; // release what we'd buffered — we're not forwarding it
        writeErrorEnvelope(res, 413, 'invalid_request_error', `request body exceeds ${maxRequestBody} byte limit`);
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', async () => {
      if (oversized) return; // already answered with 413 above; nothing left to do
      const rawBody = Buffer.concat(chunks);
      const contentEncoding = req.headers['content-encoding'] || 'identity';

      let bodyCtx = { raw: rawBody, text: '', json: null, encoding: contentEncoding, readable: true };
      if (rawBody.length > 0) {
        bodyCtx = decodeRequestBody(rawBody, contentEncoding, log);
        if (bodyCtx.readable && Buffer.byteLength(bodyCtx.text, 'utf8') > maxRequestBody) {
          // Decoded (decompressed) size can exceed the raw wire size — check both, per §12
          // item 5. Same treatment as an oversized raw body: 413, no passthrough.
          writeErrorEnvelope(res, 413, 'invalid_request_error', `decoded request body exceeds ${maxRequestBody} byte limit`);
          return;
        }
      }

      // model===null covers BOTH "couldn't decode" and "decoded fine but no model field" —
      // that conflation is inherited unchanged from Phase 1's extractModel() semantics.
      const model = bodyCtx.readable && bodyCtx.json && bodyCtx.json.model ? bodyCtx.json.model : null;

      try {
        onRequest({
          method: req.method,
          path: req.url,
          headers: req.headers,
          contentEncoding,
          bodyBytes: rawBody.length,
          model,
        }, log);
      } catch (e) {
        log(`WARN: onRequest hook threw: ${e.message} — observation only, request unaffected`);
      }

      // Routing seam (§12 item 1): only consulted for the two Anthropic Messages paths — every
      // other path on an intercepted host (incl. Phase 4's bootstrap endpoint) never reaches
      // `route` at all and goes straight to forwardToAnthropic, same as Phase 1.
      if (isRoutablePath(req.method, req.url)) {
        let handled = false;
        try {
          handled = await route({ req, res, method: req.method, body: bodyCtx, log });
        } catch (e) {
          // Routing is fail-closed (§7) — unlike the observation hooks above, we do not
          // silently swallow this into an accidental passthrough of a request the user aimed
          // at a different model. If headers are already out we can't recover; otherwise
          // answer with a generic 500 so this looks like the "programming error" row of §7's
          // table rather than a hang.
          log(`ERROR: route hook threw: ${e.message}`);
          if (!res.headersSent) {
            writeErrorEnvelope(res, 500, 'api_error', e.message);
          } else {
            try { res.destroy(); } catch {}
          }
          return;
        }
        if (handled) return;
      }

      forwardToAnthropic({ req, res, rawBody, log, httpsRequestFn, upstreamPort, upstreamTlsOptions, upstreamHostname, onResponse });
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
 *
 * Phase 2 (§12 item 10): accepts an `adapters` option so callers/launcher.js don't need any
 * new plumbing when real routing lands. Nothing in this file knows how to build a real `route`
 * from `adapters` yet — that assembly (registry resolution, IR dispatch) lives in the sibling
 * lib/modelProxyRoute.js, which this file deliberately does not import. `adapters` is accepted
 * and threaded to `buildRoute` (also injectable) purely as a seam: the default `buildRoute`
 * ignores `adapters` and returns the same always-decline `defaultRoute`, so passing `adapters`
 * today is inert and Phase 1 behavior is preserved byte for byte. This is why launcher.js needs
 * zero changes to keep working, and only a one-line addition (passing `adapters`/a real
 * `buildRoute`) once lib/modelProxyRoute.js exists.
 */
function defaultBuildRoute(adapters, opts) {
  if (!Array.isArray(adapters) || adapters.length === 0) return defaultRoute;
  // Lazy require (not top-level): lib/modelProxyRoute.js requires this file back (for
  // forwardToAnthropic, used on its marker-stripped passthrough path — §8/§12 item 7), so this
  // require is deferred to call time, well after both modules have finished their own top-level
  // execution, and never forms an actual load-time cycle either way round.
  const { buildRoute } = require('./modelProxyRoute');
  return buildRoute(adapters, opts);
}

function createProxy({
  hosts = DEFAULT_HOSTS,
  onRequest = defaultOnRequest,
  onResponse = defaultOnResponse,
  route,
  adapters = [],
  buildRoute = defaultBuildRoute,
  log = defaultLog,
  netConnect = net.connect,
  httpsRequestFn = https.request,
  upstreamPort = 443,
  upstreamTlsOptions = {},
  upstreamHostname,
  maxRequestBody,
  caDir,
  fsImpl,
  now,
} = {}) {
  const ca = ensureCa({ hosts, dir: caDir, fsImpl, now });
  const resolvedRoute = route || buildRoute(adapters, { log }) || defaultRoute;
  const embeddedServer = makeEmbeddedServer({
    onRequest, onResponse, route: resolvedRoute, log, httpsRequestFn, upstreamPort,
    upstreamTlsOptions, upstreamHostname, maxRequestBody,
  });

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
  MAX_REQUEST_BODY,
  portFromEnv,
  pidFilePath,
  logFilePath,
  isInterceptedHost,
  isRoutablePath,
  decodeRequestBody,
  extractModel,
  blindTunnel,
  forwardToAnthropic,
  makeEmbeddedServer,
  interceptConnection,
  createProxy,
  defaultRoute,
  defaultOnRequest,
  defaultOnResponse,
  defaultLog,
};
