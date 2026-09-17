'use strict';

/*
 * lib/modelProxyIr.js — the proxy-owned IR → Anthropic wire-protocol translator.
 * Phase 2 of the model-proxy layer; see docs/model-proxy-adapter-design.md §5 for the frozen IR
 * event set and the invariants this file must guarantee (§4 for the adapter contract this
 * consumes, §2 for why the IR exists at all).
 *
 * This is the ONLY place in the repo that knows how to turn a normalized IR event stream into
 * Anthropic SSE frames or a single Messages JSON object. Every provider adapter (Phase 3+) only
 * ever produces IR (`text`/`thinking`/`thinking_state`/`tool_call`/`tool_args`/`tool_call_end`/
 * `usage`/`stop`); this file carries ALL of the Anthropic-protocol bookkeeping — block indices,
 * FIFO tool-call serialization, thinking-signature deferral, stop_reason forcing, usage
 * accumulation, no-stop synthesis, mid-stream error framing — exactly once, so no adapter has
 * to get it right on its own (that bookkeeping is "exactly the half where the reference
 * implementation's bugs live" — §2).
 *
 * Two exports, per §5:
 *   - serializeToAnthropicSse(irIterable, res, meta) — writes text/event-stream frames to `res`
 *   - assembleAnthropicMessage(irIterable, meta)     — folds the SAME IR into one Messages JSON
 *
 * The assembler does NOT re-parse its own SSE output (the reference implementation's
 * assemble.go exists only because it has no IR — §2). Both entry points share one internal
 * event-folding state machine (`foldIr` below) that walks the IR exactly once and calls a set of
 * hooks; serializeToAnthropicSse renders those hook calls as SSE frames, assembleAnthropicMessage
 * renders them into a content[] array. Sharing this core is what makes it structurally
 * impossible for the two consumers to diverge on block indices, ordering, or degradation rules.
 */

const crypto = require('crypto');

function defaultLog(...a) {
  console.error('[model-proxy]', ...a);
}

function defaultGenId() {
  return 'msg_' + crypto.randomBytes(12).toString('hex');
}

/*
 * vmp1:<adapterId>:<base64url(state)> — §8's signature marker format, response-path half.
 * `thinking_state`'s raw string is opaque to the adapter (§5); something has to turn it into the
 * `signature` string Anthropic's wire format expects, and that can only happen here (the
 * serializer/assembler are the only places that ever see a thinking block close). The request-path
 * half (scanning for `vmp1:`, decoding, stripping, injecting `proxy_state`) is lib/modelProxyRoute.js's
 * job — out of this file's scope. Injectable so tests don't hardcode the marker format and so a
 * caller can swap in the exact function modelProxyRoute.js uses if the two need to agree byte-for-byte.
 */
function defaultFormatSignature(adapterId, rawState) {
  const b64 = Buffer.from(rawState == null ? '' : String(rawState), 'utf8').toString('base64url');
  return `vmp1:${adapterId || ''}:${b64}`;
}

const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'];

function usageToAnthropic(usage) {
  return {
    input_tokens: usage.input || 0,
    output_tokens: usage.output || 0,
    cache_creation_input_tokens: usage.cacheWrite || 0,
    cache_read_input_tokens: usage.cacheRead || 0,
  };
}

/**
 * @typedef {
 *   | { type: 'text',           text: string }
 *   | { type: 'thinking',       text: string }
 *   | { type: 'thinking_state', state: string }
 *   | { type: 'tool_call',      id: string, name: string }
 *   | { type: 'tool_args',      id: string, json: string }
 *   | { type: 'tool_call_end',  id: string }
 *   | { type: 'usage',          input?: number, output?: number,
 *                               cacheRead?: number, cacheWrite?: number }
 *   | { type: 'stop',           reason: StopReason, stopSequence?: string }
 * } IrEvent
 *
 * @typedef {'end_turn'|'tool_use'|'max_tokens'|'stop_sequence'|'refusal'|'pause_turn'} StopReason
 */

/*
 * Shared state machine (module-private). Walks `irIterable` exactly once, in order, and invokes
 * `hooks` at each lifecycle point. Hooks are plain callbacks; foldIr doesn't care whether they
 * write SSE frames or push into an array — that's the only difference between the two exported
 * functions below.
 *
 * hooks:
 *   onStart(usageAnthropic)                     — fires exactly once (§5 invariant 1)
 *   onBlockOpen(block)                           — block: {type,index,id?,name?}
 *   onTextDelta(block, text)
 *   onThinkingDelta(block, text)
 *   onSignature(block, signature)                — always immediately before onBlockClose(block)
 *   onToolArgs(block, json)
 *   onBlockClose(block)
 *   onFinalize(stopReason, stopSequence, usageAnthropic)
 *   onMidStreamError(err)                        — only ever called after onStart has fired;
 *                                                   if omitted, foldIr rethrows instead
 *
 * If the wrapped iterable throws BEFORE onStart ever fired, foldIr rethrows unconditionally
 * (there is no way to distinguish "started" from "not started" for a caller that never sends
 * bytes anywhere — see assembleAnthropicMessage below) — that's the caller's cue to treat it as
 * a pre-stream failure (HTTP status, not a wire frame).
 */
async function foldIr(irIterable, hooks, meta = {}) {
  const log = meta.log || defaultLog;
  const formatSignature = meta.formatSignature || defaultFormatSignature;
  const adapterId = meta.adapterId || '';

  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let started = false;
  let nextIndex = 0;
  let open = null; // {type, index, id?, name?, pendingSignature?}
  let sawToolUse = false;
  let stopReceived = false;

  const tools = new Map(); // id -> {name, chunks:[], flushed:0, ended:false}
  const toolQueue = [];
  let activeToolId = null;

  function ensureStarted() {
    if (started) return;
    started = true;
    if (hooks.onStart) hooks.onStart(usageToAnthropic(usage));
  }

  function closeOpen() {
    if (!open) return;
    if (open.type === 'thinking' && open.pendingSignature != null) {
      const sig = formatSignature(adapterId, open.pendingSignature);
      if (hooks.onSignature) hooks.onSignature(open, sig);
    }
    if (hooks.onBlockClose) hooks.onBlockClose(open);
    if (open.type === 'tool_use' && open.id === activeToolId) activeToolId = null;
    open = null;
  }

  function openBlock(type, extra) {
    closeOpen();
    open = Object.assign({ type, index: nextIndex++ }, extra);
    if (type === 'tool_use') sawToolUse = true;
    if (hooks.onBlockOpen) hooks.onBlockOpen(open);
    return open;
  }

  function flushTool(tool, block) {
    for (; tool.flushed < tool.chunks.length; tool.flushed++) {
      if (hooks.onToolArgs) hooks.onToolArgs(block, tool.chunks[tool.flushed]);
    }
  }

  // Only one tool_use block may be open at a time (Anthropic content blocks can't interleave).
  // Adapters may emit tool_call/tool_args for several ids in any order (§5); this is the FIFO
  // queue + single-active-slot + fragment-buffering that makes that legal.
  function maybeActivateNextTool() {
    while (!activeToolId && toolQueue.length) {
      const id = toolQueue.shift();
      const tool = tools.get(id);
      if (!tool) continue;
      const block = openBlock('tool_use', { id, name: tool.name });
      activeToolId = id;
      flushTool(tool, block);
      if (tool.ended) closeOpen(); // clears activeToolId; loop tries the next queued call
    }
  }

  function finalize(stopReason, stopSequence) {
    ensureStarted();
    closeOpen();
    // §5: any tool_use block ever emitted forces stop_reason, regardless of what the adapter said.
    const forced = sawToolUse ? 'tool_use' : stopReason;
    const seq = stopSequence == null ? null : stopSequence;
    if (hooks.onFinalize) hooks.onFinalize(forced, seq, usageToAnthropic(usage));
  }

  function handle(ev) {
    switch (ev.type) {
      case 'text':
        ensureStarted();
        if (open && open.type === 'text') {
          if (hooks.onTextDelta) hooks.onTextDelta(open, ev.text);
        } else {
          const block = openBlock('text', {});
          if (hooks.onTextDelta) hooks.onTextDelta(block, ev.text);
        }
        break;

      case 'thinking':
        ensureStarted();
        if (open && open.type === 'thinking') {
          if (hooks.onThinkingDelta) hooks.onThinkingDelta(open, ev.text);
        } else {
          const block = openBlock('thinking', {});
          if (hooks.onThinkingDelta) hooks.onThinkingDelta(block, ev.text);
        }
        break;

      case 'thinking_state':
        ensureStarted();
        // §5: no open thinking block → open an empty one carrying just the signature, so the
        // next turn's round trip doesn't break.
        if (!(open && open.type === 'thinking')) openBlock('thinking', {});
        open.pendingSignature = ev.state;
        break;

      case 'tool_call':
        ensureStarted();
        if (!tools.has(ev.id)) {
          tools.set(ev.id, { name: ev.name, chunks: [], flushed: 0, ended: false });
          toolQueue.push(ev.id);
        }
        maybeActivateNextTool();
        break;

      case 'tool_args': {
        ensureStarted();
        let tool = tools.get(ev.id);
        if (!tool) {
          // Contract (R4) assumes tool_call always precedes tool_args; tolerate violation rather
          // than drop data.
          tool = { name: '', chunks: [], flushed: 0, ended: false };
          tools.set(ev.id, tool);
          toolQueue.push(ev.id);
        }
        tool.chunks.push(ev.json);
        if (activeToolId === ev.id) flushTool(tool, open);
        else maybeActivateNextTool();
        break;
      }

      case 'tool_call_end': {
        ensureStarted();
        const tool = tools.get(ev.id);
        if (tool) tool.ended = true;
        if (activeToolId === ev.id) closeOpen();
        maybeActivateNextTool();
        break;
      }

      case 'usage':
        for (const f of USAGE_FIELDS) {
          if (ev[f] != null) usage[f] = ev[f];
        }
        break;

      case 'stop':
        stopReceived = true;
        finalize(ev.reason, ev.stopSequence);
        break;

      default:
        log(`WARN: unknown IR event type ${JSON.stringify(ev && ev.type)}, ignoring`);
    }
  }

  try {
    for await (const ev of irIterable) {
      handle(ev);
      if (stopReceived) break; // 'stop' must be the last IR event (§5); ignore anything after
    }
    if (!stopReceived) finalize('end_turn', null); // §5 invariant 5: synthesize end_turn
  } catch (err) {
    if (!started) throw err; // pre-stream failure — caller maps this to an HTTP status
    if (hooks.onMidStreamError) hooks.onMidStreamError(err);
    else throw err;
    return;
  }
}

function blockStartPayload(block) {
  if (block.type === 'text') return { type: 'text', text: '' };
  if (block.type === 'thinking') return { type: 'thinking', thinking: '' };
  if (block.type === 'tool_use') return { type: 'tool_use', id: block.id, name: block.name, input: {} };
  return { type: block.type };
}

/**
 * Serialize an IR stream to Anthropic's text/event-stream wire format, writing directly to `res`.
 *
 * @param {AsyncIterable<IrEvent>} irIterable
 * @param {{write:Function, writeHead?:Function, end:Function}} res  HTTP response — owned 100%
 *   by the proxy (§4); this function is one of the only two writers of it that ever exist.
 * @param {Object} [meta]
 * @param {string} [meta.requested]        Client's original model string — becomes message.model.
 * @param {string} [meta.adapterId]        Fed into the thinking-signature marker (§8).
 * @param {(msg:string)=>void} [meta.log]  Defaults to `(...a) => console.error('[model-proxy]', ...a)`.
 * @param {()=>string} [meta.genId]        Message id generator seam.
 * @param {(adapterId:string, state:string)=>string} [meta.formatSignature]  Signature format seam.
 */
async function serializeToAnthropicSse(irIterable, res, meta = {}) {
  const log = meta.log || defaultLog;
  const genId = meta.genId || defaultGenId;
  const requested = meta.requested;
  let headersWritten = false;

  function writeFrame(event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  const hooks = {
    onStart(usage) {
      headersWritten = true;
      if (typeof res.writeHead === 'function') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
      }
      writeFrame('message_start', {
        type: 'message_start',
        message: {
          id: genId(),
          type: 'message',
          role: 'assistant',
          model: requested,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      });
    },
    onBlockOpen(block) {
      writeFrame('content_block_start', {
        type: 'content_block_start',
        index: block.index,
        content_block: blockStartPayload(block),
      });
    },
    onTextDelta(block, text) {
      writeFrame('content_block_delta', {
        type: 'content_block_delta',
        index: block.index,
        delta: { type: 'text_delta', text },
      });
    },
    onThinkingDelta(block, text) {
      writeFrame('content_block_delta', {
        type: 'content_block_delta',
        index: block.index,
        delta: { type: 'thinking_delta', thinking: text },
      });
    },
    onSignature(block, signature) {
      writeFrame('content_block_delta', {
        type: 'content_block_delta',
        index: block.index,
        delta: { type: 'signature_delta', signature },
      });
    },
    onToolArgs(block, json) {
      writeFrame('content_block_delta', {
        type: 'content_block_delta',
        index: block.index,
        delta: { type: 'input_json_delta', partial_json: json },
      });
    },
    onBlockClose(block) {
      writeFrame('content_block_stop', { type: 'content_block_stop', index: block.index });
    },
    onFinalize(stopReason, stopSequence, usageFinal) {
      writeFrame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: stopSequence },
        usage: usageFinal,
      });
      writeFrame('message_stop', { type: 'message_stop' });
    },
    onMidStreamError(err) {
      log('mid-stream adapter error:', (err && err.message) || err);
      writeFrame('error', {
        type: 'error',
        error: { type: 'api_error', message: `[void model-proxy] ${(err && err.message) || String(err)}` },
      });
      // No message_stop after an error frame (§5 invariant 6) — status is already 200.
    },
  };

  try {
    await foldIr(irIterable, hooks, meta);
  } finally {
    if (headersWritten) res.end();
  }
}

/**
 * Fold an IR stream into a single Anthropic Messages JSON object. Consumes the same IR directly
 * — never re-parses SSE (§2/§5).
 *
 * @param {AsyncIterable<IrEvent>} irIterable
 * @param {Object} [meta]  Same shape as serializeToAnthropicSse's meta (no `res`-related fields apply).
 * @returns {Promise<Object>} An Anthropic Messages API response object.
 */
async function assembleAnthropicMessage(irIterable, meta = {}) {
  const genId = meta.genId || defaultGenId;
  const requested = meta.requested;

  const blocks = []; // ordered list of {type, text, signature, id, name, argsChunks}
  const byIndex = new Map();
  let finalStopReason = null;
  let finalStopSequence = null;
  let finalUsage = null;

  const hooks = {
    onBlockOpen(block) {
      const rec = { type: block.type, text: '', signature: '', id: block.id, name: block.name, argsChunks: [] };
      blocks.push(rec);
      byIndex.set(block.index, rec);
    },
    onTextDelta(block, text) {
      byIndex.get(block.index).text += text;
    },
    onThinkingDelta(block, text) {
      byIndex.get(block.index).text += text;
    },
    onSignature(block, signature) {
      byIndex.get(block.index).signature = signature;
    },
    onToolArgs(block, json) {
      byIndex.get(block.index).argsChunks.push(json);
    },
    onFinalize(stopReason, stopSequence, usageFinal) {
      finalStopReason = stopReason;
      finalStopSequence = stopSequence;
      finalUsage = usageFinal;
    },
    // No res, no bytes ever written for this consumer — any failure (before or after "start")
    // is indistinguishable from a normal error and must just propagate (§7 D-18b: nothing has
    // been sent yet, so this is an ordinary HTTP-status failure, never a wire frame).
    onMidStreamError(err) {
      throw err;
    },
  };

  await foldIr(irIterable, hooks, meta);

  const content = [];
  for (const b of blocks) {
    if (b.type === 'text') {
      if (b.text === '') continue; // §5: drop empty text blocks
      content.push({ type: 'text', text: b.text });
    } else if (b.type === 'thinking') {
      if (b.text === '' && b.signature === '') continue; // §5: drop only if both are empty
      content.push({ type: 'thinking', thinking: b.text, signature: b.signature });
    } else if (b.type === 'tool_use') {
      const joined = b.argsChunks.join('');
      let input = {};
      if (joined.trim() !== '') {
        try {
          const parsed = JSON.parse(joined);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed;
        } catch (e) {
          input = {}; // §5: invalid JSON degrades to {} — the call itself is still reported
        }
      }
      content.push({ type: 'tool_use', id: b.id, name: b.name, input });
    }
  }

  return {
    id: genId(),
    type: 'message',
    role: 'assistant',
    model: requested,
    content,
    stop_reason: finalStopReason,
    stop_sequence: finalStopSequence,
    usage: finalUsage || usageToAnthropic({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
  };
}

module.exports = {
  serializeToAnthropicSse,
  assembleAnthropicMessage,
};
