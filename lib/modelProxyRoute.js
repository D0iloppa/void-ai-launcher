'use strict';

/*
 * lib/modelProxyRoute.js — the routing branch that plugs into lib/modelProxy.js's injectable
 * `route` seam (§12 item 1) once adapters exist. This is the only file in Phase 2 that actually
 * dispatches a resolved model to an adapter and turns its IR stream into an HTTP response.
 *
 * Spec: docs/model-proxy-adapter-design.md §4 (adapter contract), §7 (fail-closed failure
 * semantics + error envelope), §8 (cross-cutting ownership — proxy_state injection, signature
 * marker format/removal, count_tokens estimator), §12 items 1/9.
 *
 * ── The signature marker: ONE shared implementation, not two ──────────────────────────────────
 * lib/modelProxyIr.js formats a thinking block's signature on the RESPONSE side, but leaves the
 * exact format function injectable (`meta.formatSignature`, defaulting to its own private
 * `defaultFormatSignature` when the caller doesn't supply one). This file owns the REQUEST side
 * (scanning for the marker, decoding it back into `proxy_state`, stripping it before anything
 * reaches Anthropic) and therefore also owns the canonical `formatSignature`/`parseSignature`
 * pair used for BOTH directions in production: every call this file makes into
 * serializeToAnthropicSse/assembleAnthropicMessage passes `meta.formatSignature = formatSignature`
 * (defined once, below), so the bytes written on a thinking block's close are decoded by the
 * exact same function's inverse when that block comes back on a later turn. If two independent
 * implementations existed, a version-format drift would silently break exactly the session-
 * switching case the design calls out (codex model this turn, Claude model next turn) — see the
 * round-trip test in test/modelProxyRoute.test.js.
 */

const https = require('https');
const { createRegistry, resolve } = require('./modelProxyRegistry');
const { serializeToAnthropicSse, assembleAnthropicMessage } = require('./modelProxyIr');

function defaultLog(...a) {
  console.error('[model-proxy]', ...a);
}

// ── §8: vmp1:<adapterId>:<base64url(state)> — the ONE definition of the marker format, shared
// by both directions (see file header). 'vmp1:' must keep being recognized for removal even if a
// future format bumps the version prefix (§8's closing note) — that concern belongs to whoever
// introduces vmp2, not Phase 2.
const MARKER_PREFIX = 'vmp1:';
const MARKER_PREFIX_BUF = Buffer.from(MARKER_PREFIX, 'utf8');

function formatSignature(adapterId, rawState) {
  const b64 = Buffer.from(rawState == null ? '' : String(rawState), 'utf8').toString('base64url');
  return `${MARKER_PREFIX}${adapterId || ''}:${b64}`;
}

// Inverse of formatSignature. Returns null if `sig` isn't one of our markers.
function parseSignature(sig) {
  if (typeof sig !== 'string' || !sig.startsWith(MARKER_PREFIX)) return null;
  const rest = sig.slice(MARKER_PREFIX.length);
  const idx = rest.indexOf(':');
  if (idx === -1) return null;
  const adapterId = rest.slice(0, idx);
  try {
    const state = Buffer.from(rest.slice(idx + 1), 'base64url').toString('utf8');
    return { adapterId, state };
  } catch {
    return null;
  }
}

// ── §7: error envelope + status clamping ────────────────────────────────────────────────────
const ALLOWED_STATUSES = new Set([400, 401, 403, 404, 408, 413, 429, 500, 502, 503, 504]);

function clampStatus(status) {
  return ALLOWED_STATUSES.has(status) ? status : 502;
}

function errorEnvelopeFor(err) {
  if (err && err.anthropic && typeof err.anthropic === 'object') {
    const { status, type, message } = err.anthropic;
    return {
      status: clampStatus(status),
      type: type || 'api_error',
      message: message || (err && err.message) || 'unknown error',
    };
  }
  return { status: 502, type: 'api_error', message: (err && err.message) || String(err) };
}

function writeErrorEnvelope(res, status, type, message) {
  try {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type, message: `[void model-proxy] ${message}` } }));
  } catch {
    // res may already be gone (client disconnected) — nothing more we can do.
  }
}

// ── §12 item 6: only these two paths ever reach here (modelProxy.js already filters), but this
// file still needs to tell them apart for count_tokens vs. messages handling. ─────────────────
function isCountTokensPath(url) {
  return (url || '').split('?')[0] === '/v1/messages/count_tokens';
}

// ── §7: timeouts. Env-overridable (VOID_MODEL_PROXY_FIRST_EVENT_TIMEOUT_MS /
// VOID_MODEL_PROXY_IDLE_TIMEOUT_MS), mirroring Phase 1's VOID_MODEL_PROXY_PORT convention. ─────
function msFromEnv(name, fallback) {
  const raw = process.env[name];
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function firstEventTimeoutFromEnv() {
  return msFromEnv('VOID_MODEL_PROXY_FIRST_EVENT_TIMEOUT_MS', 60000);
}

function idleTimeoutFromEnv() {
  return msFromEnv('VOID_MODEL_PROXY_IDLE_TIMEOUT_MS', 120000);
}

/*
 * Wraps an adapter's IR AsyncIterable so that a slow first event, or a slow gap between later
 * events, becomes a thrown error carrying `err.anthropic = {status: 504, ...}` instead of hanging
 * forever. Injectable timeouts (ms) — tests use tiny values, never real multi-second waits.
 */
async function* withTimeouts(iterable, { firstEventTimeoutMs, idleTimeoutMs }) {
  const it = iterable[Symbol.asyncIterator]();
  let first = true;
  for (;;) {
    const timeoutMs = first ? firstEventTimeoutMs : idleTimeoutMs;
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const label = first ? 'first event' : 'idle';
        const e = new Error(`${label} timeout after ${timeoutMs}ms waiting on adapter`);
        e.anthropic = { status: 504, type: 'api_error', message: e.message };
        reject(e);
      }, timeoutMs);
      if (timer.unref) timer.unref();
    });
    let result;
    try {
      result = await Promise.race([it.next(), timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }
    if (result.done) return;
    first = false;
    yield result.value;
  }
}

// ── §8: proxy_state injection (request -> adapter direction) ───────────────────────────────
// Adds `proxy_state` to every thinking block of every assistant message: the raw string this
// SAME adapter previously emitted as `thinking_state`, or null (including when the signature
// belongs to a DIFFERENT adapterId — a session that switched providers must not leak the old
// provider's opaque state into the new one). Never mutates the input; adapters get a shallow
// clone. Adapters never see `block.signature` "as theirs" — it's still present on the block for
// completeness, but the contract (§4) says adapters must not read it, only `proxy_state`.
function injectProxyState(bodyJson, adapterId) {
  if (!bodyJson || !Array.isArray(bodyJson.messages)) return bodyJson;
  const messages = bodyJson.messages.map((msg) => {
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) return msg;
    const content = msg.content.map((block) => {
      if (!block || block.type !== 'thinking') return block;
      const parsed = parseSignature(block.signature);
      const proxy_state = parsed && parsed.adapterId === adapterId ? parsed.state : null;
      return { ...block, proxy_state };
    });
    return { ...msg, content };
  });
  return { ...bodyJson, messages };
}

// ── §8: passthrough-path signature stripping ────────────────────────────────────────────────
// Removes any thinking block whose signature carries OUR marker (Anthropic rejects a thinking
// block whose signature isn't one of its own) from a body about to go to the real Anthropic API.
// Blocks with a genuine Anthropic signature are left untouched.
function stripMarkerBlocks(bodyJson) {
  if (!bodyJson || !Array.isArray(bodyJson.messages)) return bodyJson;
  const messages = bodyJson.messages.map((msg) => {
    if (!msg || !Array.isArray(msg.content)) return msg;
    const content = msg.content.filter((block) => {
      if (!block || block.type !== 'thinking') return true;
      return !(typeof block.signature === 'string' && block.signature.startsWith(MARKER_PREFIX));
    });
    return { ...msg, content };
  });
  return { ...bodyJson, messages };
}

/*
 * A request whose model resolved to null (not ours) is normally a plain passthrough
 * (route returns false — modelProxy.js's forwardToAnthropic sends the ORIGINAL bytes untouched).
 * But if a proxy-issued marker is present in that untouched body, Anthropic will reject it, so
 * this file must rewrite it itself before forwarding — forwardToAnthropic can't do this (it
 * always forwards the caller-provided rawBody verbatim), so we reuse it here with a REWRITTEN
 * buffer and re-request headers (content-encoding dropped since we no longer send the original
 * compressed bytes; content-length is recomputed by forwardToAnthropic itself from the buffer).
 */
function forwardWithMarkerStripped(ctx, body, opts) {
  const { req, res, log } = ctx;
  // Lazy require: modelProxy.js's defaultBuildRoute lazily requires this file at call time (well
  // after both modules have finished their own top-level execution), so this reverse edge never
  // forms an actual load-time cycle.
  const { forwardToAnthropic } = require('./modelProxy');
  const rewritten = stripMarkerBlocks(body.json);
  const newBuf = Buffer.from(JSON.stringify(rewritten), 'utf8');
  delete req.headers['content-encoding'];
  forwardToAnthropic({
    req,
    res,
    rawBody: newBuf,
    log,
    httpsRequestFn: opts.httpsRequestFn,
    upstreamPort: opts.upstreamPort,
    upstreamTlsOptions: opts.upstreamTlsOptions,
    upstreamHostname: opts.upstreamHostname,
  });
  return true;
}

// ── §8: the shared count_tokens estimator ───────────────────────────────────────────────────
// Depends only on the shape of an Anthropic Messages request. Deliberately biased toward
// OVER-estimating (Claude Code uses this value to decide when to compact — underestimating risks
// a context overflow, overestimating just triggers an earlier, graceful compaction).
const CHARS_PER_TOKEN = 3.5;
const BLOCK_OVERHEAD_TOKENS = 4;
const IMAGE_CHAR_EQUIVALENT = 1000;

function codepointLen(s) {
  return typeof s === 'string' ? [...s].length : 0;
}

function blockCharLen(block) {
  if (typeof block === 'string') return codepointLen(block);
  if (!block || typeof block !== 'object') return 0;
  switch (block.type) {
    case 'text':
      return codepointLen(block.text);
    case 'thinking':
      return codepointLen(block.thinking);
    case 'image':
      return IMAGE_CHAR_EQUIVALENT;
    case 'tool_use':
      return codepointLen(block.name) + codepointLen(JSON.stringify(block.input || {}));
    case 'tool_result': {
      if (typeof block.content === 'string') return codepointLen(block.content);
      if (Array.isArray(block.content)) {
        return block.content.reduce((sum, c) => {
          if (c && c.type === 'text') return sum + codepointLen(c.text);
          if (c && c.type === 'image') return sum + IMAGE_CHAR_EQUIVALENT;
          return sum;
        }, 0);
      }
      return 0;
    }
    default:
      return 0;
  }
}

function estimateTokens(body) {
  if (!body || typeof body !== 'object') return 1;
  let chars = 0;
  let blocks = 0;

  if (typeof body.system === 'string') {
    chars += codepointLen(body.system);
    blocks += 1;
  } else if (Array.isArray(body.system)) {
    for (const block of body.system) {
      blocks += 1;
      chars += blockCharLen(block);
    }
  }

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      const content = msg && msg.content;
      if (typeof content === 'string') {
        blocks += 1;
        chars += codepointLen(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          blocks += 1;
          chars += blockCharLen(block);
        }
      }
    }
  }

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      blocks += 1;
      chars += codepointLen(tool && tool.name);
      chars += codepointLen(tool && tool.description);
      chars += codepointLen(JSON.stringify((tool && tool.input_schema) || {}));
    }
  }

  const tokens = Math.ceil(chars / CHARS_PER_TOKEN) + blocks * BLOCK_OVERHEAD_TOKENS;
  return Math.max(1, tokens);
}

// ── count_tokens handling (§8, §10-G) ───────────────────────────────────────────────────────
function handleCountTokens(ctx, resolution, adapter, bodyForAdapter) {
  const { res } = ctx;
  const n = typeof adapter.countTokens === 'function'
    ? adapter.countTokens(bodyForAdapter, resolution)
    : estimateTokens(bodyForAdapter);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ input_tokens: Math.max(1, Math.trunc(n) || 1) }));
  return true;
}

// ── /v1/messages handling: adapter dispatch + IR consumption (§4, §5, §7) ──────────────────
async function handleMessages(ctx, resolution, adapter, adapterCtx, opts) {
  const { res } = ctx;
  const { firstEventTimeoutMs, idleTimeoutMs, log } = opts;

  let ir;
  try {
    ir = adapter.run(adapterCtx);
  } catch (err) {
    const e = errorEnvelopeFor(err);
    writeErrorEnvelope(res, e.status, e.type, e.message);
    return true;
  }

  const wrapped = withTimeouts(ir, { firstEventTimeoutMs, idleTimeoutMs });
  const meta = { requested: resolution.requested, adapterId: adapter.id, formatSignature, log };

  if (adapterCtx.stream) {
    try {
      await serializeToAnthropicSse(wrapped, res, meta);
    } catch (err) {
      // Only reaches here for a PRE-stream failure (foldIr rethrows when nothing was ever
      // written) — a mid-stream failure is turned into an `event: error` frame internally and
      // does not throw (§7 D-18).
      const e = errorEnvelopeFor(err);
      writeErrorEnvelope(res, e.status, e.type, e.message);
    }
    return true;
  }

  try {
    const message = await assembleAnthropicMessage(wrapped, meta);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(message));
  } catch (err) {
    // Non-streaming: nothing is ever written before the whole IR has folded successfully, so ANY
    // throw (early or late) is still a clean, un-sent HTTP error response (§7 D-18b).
    const e = errorEnvelopeFor(err);
    writeErrorEnvelope(res, e.status, e.type, e.message);
  }
  return true;
}

/*
 * createRoute — builds the `route(ctx)` function consumed by lib/modelProxy.js's
 * makeEmbeddedServer (ctx = { req, res, method, body, log }, body = the shared decoded body
 * context { raw, text, json, encoding, readable }).
 */
function createRoute(options = {}) {
  const {
    adapters = [],
    log: defaultRouteLog = defaultLog,
    httpsRequestFn = https.request,
    upstreamPort = 443,
    upstreamTlsOptions = {},
    upstreamHostname = null,
    firstEventTimeoutMs = firstEventTimeoutFromEnv(),
    idleTimeoutMs = idleTimeoutFromEnv(),
  } = options;

  const registry = createRegistry({ adapters });
  const adapterById = new Map(adapters.map((a) => [a.id, a]));

  return async function route(ctx) {
    const { req, res, body } = ctx;
    const log = ctx.log || defaultRouteLog;

    // §7: routing judgment requires a parsed body. An undecodable body already got a WARN from
    // decodeRequestBody upstream — here that just means "can't route", never "can't strip".
    if (!body || !body.readable || !body.json) return false;

    const hasMarker = Buffer.isBuffer(body.raw) && body.raw.includes(MARKER_PREFIX_BUF);

    const requestedModel = typeof body.json.model === 'string' ? body.json.model : null;
    const resolution = requestedModel ? resolve(registry, requestedModel, body.json) : null;

    if (!resolution) {
      // Not our model -> Anthropic passthrough (§7's fail-safe binary). Only rewrite (and thus
      // deviate from byte-identical) if a marker is actually present (§8/§12 item 7).
      if (hasMarker) {
        return forwardWithMarkerStripped(ctx, body, { httpsRequestFn, upstreamPort, upstreamTlsOptions, upstreamHostname });
      }
      return false;
    }

    const adapter = adapterById.get(resolution.entry.adapterId);
    if (!adapter) {
      // Programming error (§7 table): resolve() found an entry but its adapterId isn't in our
      // adapter map. Should be unreachable given createRegistry's own validation, but fail loud
      // rather than silently falling through to Anthropic.
      writeErrorEnvelope(res, 500, 'api_error', `no adapter registered for id "${resolution.entry.adapterId}"`);
      return true;
    }

    const bodyForAdapter = injectProxyState(body.json, adapter.id);

    if (isCountTokensPath(req.url)) {
      return handleCountTokens(ctx, resolution, adapter, bodyForAdapter);
    }

    const controller = new AbortController();
    const onClose = () => controller.abort();
    req.on('close', onClose);

    const adapterCtx = {
      body: bodyForAdapter,
      resolution,
      stream: bodyForAdapter.stream === true,
      log,
      signal: controller.signal,
      httpsRequestFn,
    };

    try {
      return await handleMessages(ctx, resolution, adapter, adapterCtx, { firstEventTimeoutMs, idleTimeoutMs, log });
    } finally {
      req.removeListener('close', onClose);
    }
  };
}

// Consumed by lib/modelProxy.js's `defaultBuildRoute(adapters, opts)` seam (§12 item 10).
function buildRoute(adapters, opts = {}) {
  return createRoute({ adapters, ...opts });
}

module.exports = {
  createRoute,
  buildRoute,
  formatSignature,
  parseSignature,
  estimateTokens,
  clampStatus,
  errorEnvelopeFor,
  injectProxyState,
  stripMarkerBlocks,
  isCountTokensPath,
  MARKER_PREFIX,
};
