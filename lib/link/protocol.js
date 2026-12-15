'use strict';

/*
 * protocol.js — void link wire protocol (pure, no I/O, no ssh, no fs).
 *
 * Framing: newline-delimited JSON, one object per line, UTF-8. Every frame has a string `t`
 * (type). Request-like frames carry `rid`; answers carry `re` (= the rid they answer).
 * A frame longer than MAX_FRAME bytes is dropped (never buffered whole), anything that is not
 * a JSON object with a string `t` is garbage and is dropped. Neither ever throws.
 *
 * Start marker: the side that is launched by ssh (`link serve --stdio`) prints MARKER on a line
 * of its own before the first frame. Everything before it (login banners, motd, boot screens,
 * update checks…) is ignored by a reader with requireMarker:true.
 */

const PROTO_MIN = 1;
const PROTO_MAX = 1;
const MARKER = 'VOIDLINK-START/1';
const MAX_FRAME = 64 * 1024;          // bytes per line
const MAX_PRE_MARKER = 256 * 1024;    // bytes of noise tolerated before the marker
const MAX_GARBAGE_LINES = 200;        // dropped lines tolerated before the stream is declared broken
const MAX_BODY = 8000;                // message body, characters
const MAX_INSTANCES = 100;

// ── framing ──────────────────────────────────────────────────────────────────────────────────

// The wire is pure ASCII: every non-ASCII char is \uXXXX-escaped, so no console code page (cp949 on
// a Korean Windows box), shell, or terminal layer between two voids can mangle Korean text.
function encodeFrame(obj) {
  const line = JSON.stringify(obj).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  if (Buffer.byteLength(line, 'utf8') > MAX_FRAME) throw new Error('frame too large');
  return line + '\n';
}

/*
 * FrameReader — feed() raw chunks (Buffer|string) in any split/merge; emits via callbacks:
 *   onFrame(obj)          a well-formed frame
 *   onDrop(kind, info)    'garbage' | 'oversize' | 'noise'   (informational)
 *   onFatal(reason)       'no-marker' | 'garbage-limit'  — reader stops afterwards
 */
class FrameReader {
  constructor({ requireMarker = false, maxFrame = MAX_FRAME, onFrame, onDrop, onFatal } = {}) {
    this.requireMarker = requireMarker;
    this.maxFrame = maxFrame;
    this.onFrame = onFrame || (() => {});
    this.onDrop = onDrop || (() => {});
    this.onFatal = onFatal || (() => {});
    this.started = !requireMarker;
    this.buf = Buffer.alloc(0);
    this.skipping = false;   // inside an oversized line: discard until the next \n
    this.noise = 0;
    this.garbage = 0;
    this.dead = false;
  }

  feed(chunk) {
    if (this.dead) return;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b;
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl === -1) {
        const limit = this.started ? this.maxFrame : MAX_PRE_MARKER;
        if (this.buf.length > limit) {
          if (this.started) {
            if (!this.skipping) this.onDrop('oversize', { bytes: this.buf.length });
            this.skipping = true;
            this.buf = Buffer.alloc(0);
          } else {
            this.noise += this.buf.length;
            this.buf = Buffer.alloc(0);
            if (this.noise > MAX_PRE_MARKER) return this._fatal('no-marker');
          }
        }
        return;
      }
      const lineBuf = this.buf.subarray(0, nl);
      this.buf = this.buf.subarray(nl + 1);
      if (this.skipping) { this.skipping = false; continue; } // tail of an oversized line
      this._line(lineBuf);
      if (this.dead) return;
    }
  }

  _line(lineBuf) {
    if (!this.started) {
      const s = lineBuf.toString('utf8').replace(/\r$/, '');
      if (s.endsWith(MARKER)) { this.started = true; return; } // tolerate banner text glued to the marker
      this.noise += lineBuf.length + 1;
      this.onDrop('noise', { bytes: lineBuf.length });
      if (this.noise > MAX_PRE_MARKER) this._fatal('no-marker');
      return;
    }
    if (lineBuf.length > this.maxFrame) { this.onDrop('oversize', { bytes: lineBuf.length }); return; }
    let s = lineBuf.toString('utf8');
    if (s.endsWith('\r')) s = s.slice(0, -1);
    if (!s.trim()) return;
    let obj = null;
    if (s[0] === '{') { try { obj = JSON.parse(s); } catch { obj = null; } }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.t !== 'string') {
      this.garbage++;
      this.onDrop('garbage', { sample: s.slice(0, 40) });
      if (this.garbage > MAX_GARBAGE_LINES) this._fatal('garbage-limit');
      return;
    }
    this.onFrame(obj);
  }

  _fatal(reason) { this.dead = true; this.onFatal(reason); }
}

// ── negotiation ──────────────────────────────────────────────────────────────────────────────

// KNOWN_CAPS: capabilities this build understands. A capability is just a name for a set of
// frame types; the effective set is the intersection of both hellos.
const KNOWN_CAPS = ['presence', 'msg'];

function negotiate(mine, theirs) {
  const lo = Math.max(mine.min, theirs.min);
  const hi = Math.min(mine.max, theirs.max);
  if (lo > hi) return { ok: false, reason: `프로토콜 버전 불일치: 이쪽 ${mine.min}-${mine.max}, 상대 ${theirs.min}-${theirs.max} — 양쪽 void 를 업데이트하세요` };
  return { ok: true, proto: hi };
}

function parseProtoRange(p) {
  if (!p || !Number.isInteger(p.min) || !Number.isInteger(p.max) || p.min > p.max || p.min < 1) return null;
  return { min: p.min, max: p.max };
}

// ── untrusted text ───────────────────────────────────────────────────────────────────────────

// Everything that came from another machine goes through this before it is stored or drawn:
// ANSI/OSC/DCS/APC/PM escape sequences, other C0 controls (except \n and \t), DEL, C1 controls,
// and Unicode bidi-override / invisible formatting characters.
const ESC_SEQ = new RegExp([
  '\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)?',            // OSC … BEL|ST
  '\\u001b[PX^_][^\\u001b]*(?:\\u001b\\\\)?',                        // DCS/SOS/PM/APC … ST
  '\\u001b\\[[0-?]*[ -/]*[@-~]?',                                    // CSI
  '\\u001b[ -/]*[0-~]?',                                             // other ESC sequences
  '\\u009b[0-?]*[ -/]*[@-~]?',                                       // 8-bit CSI
].join('|'), 'g');
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

function sanitizeText(s, maxLen = MAX_BODY) {
  let t = String(s == null ? '' : s).replace(/\r\n?/g, '\n');
  t = t.replace(ESC_SEQ, '').replace(CONTROLS, '');
  return t.length > maxLen ? t.slice(0, maxLen) : t;
}

// One-line label (names, cwd basenames, tool names): sanitized, no newlines, short.
function sanitizeLabel(s, maxLen = 48) {
  return sanitizeText(s, maxLen * 2).replace(/[\n\t]+/g, ' ').trim().slice(0, maxLen);
}

const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function cleanInstances(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const x of list.slice(0, MAX_INSTANCES)) {
    if (!x || typeof x.id !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(x.id)) continue;
    out.push({
      id: x.id,
      label: sanitizeLabel(x.label || ''),
      tool: sanitizeLabel(x.tool || '', 24),
      session: sanitizeLabel(x.session || '', 32),
      cwd: sanitizeLabel(x.cwd || '', 48),
    });
  }
  return out;
}

module.exports = {
  PROTO_MIN, PROTO_MAX, MARKER, MAX_FRAME, MAX_PRE_MARKER, MAX_GARBAGE_LINES, MAX_BODY, MAX_INSTANCES,
  KNOWN_CAPS, ID_RE, NAME_RE,
  encodeFrame, FrameReader, negotiate, parseProtoRange,
  sanitizeText, sanitizeLabel, cleanInstances,
};
