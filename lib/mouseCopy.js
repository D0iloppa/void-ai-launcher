'use strict';

// Pure helpers for the xtermFrame wrapper's mouse handling (no I/O, no node-pty):
//   1. rewriteMouse / mapToChild / encodeMouse — the child is drawn at an offset
//      inside the frame, so outer-terminal mouse reports must be translated into
//      the child's own coordinates before the child sees them.
//   2. trackModes — which mouse encoding the child negotiated (DECSET 1006/1015/…).
//   3. createOsc52Tap — pulls the child's OSC 52 clipboard WRITES out of its
//      output so the wrapper can relay them to the outer terminal (the headless
//      terminal swallows them otherwise). Queries/reads are never relayed.
//   4. selectionSpan / selectionText — wrapper-owned selection over an
//      @xterm/headless buffer (wrapped-line joining, wide chars, trimming).
// The outer terminal is always put in SGR (1006) mode by the wrapper, so inbound
// reports are always `CSI < b ; x ; y M|m`.

const SGR_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
const PARTIAL_TAIL = /\x1b(?:\[(?:<[\d;]*)?)?$/;

// Replaces every complete SGR mouse report in `input` with fn(ev); a trailing
// partial report (split across stdin chunks) is returned as `pending` for the
// caller to prepend to the next chunk (and flush after a short timeout, since a
// lone ESC is also a real keypress).
function rewriteMouse(input, fn) {
  let pending = '';
  const m = PARTIAL_TAIL.exec(input);
  if (m) { pending = m[0]; input = input.slice(0, m.index); }
  const out = input.replace(SGR_RE, (raw, b, x, y, final) => fn({ b: +b, x: +x, y: +y, final, raw }));
  return { out, pending };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// geom: { topM, leftM, cols, rows } — 1-based outer position and size of the child's screen.
// st: { down: 0, ignore: false } per-session state. Returns {b,x,y,final} in CHILD
// coordinates, or null when the child must not see the report:
//  - a press on frame chrome (title/status/padding) is dropped together with its drag+release;
//  - a drag/release of a press the child DID receive is clamped to the content edge and
//    always delivered, so the child never sees a button stuck down;
//  - bare motion (mode 1003) outside the content is dropped.
function mapToChild(ev, st, geom) {
  const cx = ev.x - geom.leftM + 1;
  const cy = ev.y - geom.topM + 1;
  const inside = cx >= 1 && cx <= geom.cols && cy >= 1 && cy <= geom.rows;
  const out = (x, y) => ({ b: ev.b, x, y, final: ev.final });
  const edge = () => out(clamp(cx, 1, geom.cols), clamp(cy, 1, geom.rows));
  if (ev.final === 'm') {
    if (st.down > 0) { st.down--; return edge(); }
    st.ignore = false;
    return null;
  }
  if (ev.b & 32) {
    if (st.down > 0) return edge();
    return !st.ignore && inside ? out(cx, cy) : null;
  }
  if (inside) { st.down++; st.ignore = false; return out(cx, cy); }
  st.ignore = true;
  return null;
}

// DECSET/DECRST bookkeeping for the encoding the child asked for.
function newModeState() { return { sgr: false, urxvt: false, pixel: false }; }
function trackModes(st, params, on) {
  for (const p of params) {
    if (p === 1006) st.sgr = on;
    else if (p === 1015) st.urxvt = on;
    else if (p === 1016) st.pixel = on;
  }
}
const encodingOf = st => (st.pixel ? 'pixel' : st.sgr ? 'sgr' : st.urxvt ? 'urxvt' : 'x10');

// Re-encodes a (child-coordinate) report in the encoding the child negotiated.
// '' = cannot be encoded: pixel mode (1016) wants pixel coordinates we do not
// have, and legacy X10 only reaches column/row 95 as plain ASCII (ponytail:
// no latin1 Buffer path; nothing real uses X10-only on wide terminals).
function encodeMouse(ev, enc) {
  if (enc === 'sgr') return `\x1b[<${ev.b};${ev.x};${ev.y}${ev.final}`;
  const cb = (ev.final === 'm' ? (ev.b & ~3) | 3 : ev.b) + 32;
  if (enc === 'urxvt') return `\x1b[${cb};${ev.x};${ev.y}M`;
  if (enc === 'x10' && ev.x <= 95 && ev.y <= 95 && cb <= 127) {
    return '\x1b[M' + String.fromCharCode(cb, ev.x + 32, ev.y + 32);
  }
  return '';
}

// ── OSC 52 write tap ──────────────────────────────────────
// push(chunk) → array of base64 payloads (clipboard WRITES only). Handles BEL and
// ST terminators, sequences split across chunks, aborts on a stray ESC/invalid
// payload, drops anything over maxB64, and never yields a query (`?`) or an empty
// (clipboard-clearing) payload. The raw stream is NOT modified — this is a tap.
function createOsc52Tap({ maxB64 = 1 << 20 } = {}) {
  const START = '\x1b]52;';
  let buf = '';
  let skipping = false;
  const isPrefix = t => START.startsWith(t);
  return {
    push(chunk) {
      let s = buf + chunk;
      buf = '';
      const found = [];
      let i = 0;
      for (;;) {
        if (skipping) {
          const j = s.slice(i).search(/\x07|\x1b\\/);
          if (j < 0) { if (s.endsWith('\x1b')) buf = '\x1b'; return found; }
          skipping = false;
          i += j + (s[i + j] === '\x07' ? 1 : 2);
        }
        const at = s.indexOf(START, i);
        if (at < 0) {
          for (let n = Math.min(START.length - 1, s.length - i); n > 0; n--) {
            if (isPrefix(s.slice(-n))) { buf = s.slice(-n); break; }
          }
          return found;
        }
        let j = at + START.length;
        while (j < s.length && s[j] !== '\x07' && s[j] !== '\x1b') j++;
        if (j >= s.length || (s[j] === '\x1b' && j + 1 >= s.length)) {
          if (s.length - at > maxB64 + 64) skipping = true; else buf = s.slice(at);
          return found;
        }
        const end = s[j] === '\x07' ? j + 1 : (s[j + 1] === '\\' ? j + 2 : -1);
        if (end < 0) { i = j; continue; } // ESC not followed by '\': aborted sequence
        const m = /^[a-z0-7]*;([A-Za-z0-9+/]+={0,2})$/.exec(s.slice(at + START.length, j));
        if (m && m[1].length <= maxB64) found.push(m[1]);
        i = end;
      }
    },
  };
}

// ── Wrapper-owned selection over an @xterm/headless buffer ─
// Positions are { line, col }: absolute buffer line, 0-based cell column.
const order = (a, b) => (a.line > b.line || (a.line === b.line && a.col > b.col) ? [b, a] : [a, b]);

// Column span [c1, c2) of absolute line L covered by the selection a..b (both
// inclusive), widened so a double-width glyph is never cut in half; null if L is outside.
function selectionSpan(buf, a, b, L, cols) {
  [a, b] = order(a, b);
  if (L < a.line || L > b.line) return null;
  const line = buf.getLine(L);
  if (!line) return null;
  let c1 = L === a.line ? a.col : 0;
  let c2 = L === b.line ? b.col + 1 : cols;
  const w = x => { const c = line.getCell(x); return c ? c.getWidth() : 1; };
  if (c1 > 0 && w(c1) === 0) c1--;
  if (c2 > 0 && c2 < cols && w(c2 - 1) === 2) c2++;
  return [c1, Math.min(c2, cols)];
}

// Text under the selection: soft-wrapped rows are joined without a newline,
// trailing padding of each logical line is trimmed.
function selectionText(buf, a, b, cols) {
  [a, b] = order(a, b);
  let out = '';
  for (let L = a.line; L <= b.line; L++) {
    const span = selectionSpan(buf, a, b, L, cols);
    if (!span) continue;
    const line = buf.getLine(L);
    const next = L < b.line ? buf.getLine(L + 1) : null;
    let t = line.translateToString(false, span[0], span[1]);
    if (next && next.isWrapped) { out += t; continue; }
    if (span[1] >= cols || line.translateToString(true, span[1]) === '') t = t.replace(/\s+$/, '');
    out += t + (L < b.line ? '\n' : '');
  }
  return out;
}

module.exports = {
  rewriteMouse, mapToChild, newModeState, trackModes, encodingOf, encodeMouse,
  createOsc52Tap, selectionSpan, selectionText,
};
