'use strict';

/*
 * xtermFrame.js — cross-platform framed terminal built on @xterm/headless.
 *
 * It uses a real VT100/xterm parser (@xterm/headless): a node-pty child's raw output is
 * fed into an @xterm/headless Terminal, then buffer.active is read
 * cell-by-cell and COMPOSITED inside void's border/status-bar chrome.
 *
 * Unlike the earlier abandoned regex-strip approach (which broke on codex's
 * full-screen redraws), no child bytes are ever passed through and nothing is
 * regex-stripped — we always render from the parsed screen model. This is the
 * productionised version of _spike/xterm-headless-poc.js, upgraded with full
 * per-cell SGR fidelity, debounced repaints, and debounced resize handling.
 *
 * The chrome helpers below (topBar / bottomBar / computeMargins / ptyDims and
 * the color constants) are intentionally copied from lib/wrapper.js rather than
 * imported: the project owner requires wrapper.js to remain byte-for-byte
 * untouched (it is the Linux/macOS path). Keeping the strings identical means
 * the Windows frame is visually the same as the tmux frame, not degraded.
 */

// Korean IME emits Hangul Compatibility Jamo (U+3130-U+318F) for physical
// letter keys instead of ASCII — see lib/hangulKeymap.js header. Applied only
// at bare-letter control-panel/subview hotkey compares below, never to the
// raw child-stdin passthrough (child.write(input)) or free-text compose buffers.
const { hangulToQwerty } = require('./hangulKeymap');
const mouseCopy = require('./mouseCopy');
const { selectionSpan } = mouseCopy;

// ── ANSI (mirrors lib/wrapper.js) ─────────────────────────
// SIG_BG/SIG_FG default to void-signature's green but are reassigned by
// applyTheme() (called once from launcher.js at boot, alongside
// ui.setColors()/wrapper.js's own applyTheme()) so this module's frame chrome
// follows the active theme pack instead of staying hardcoded — every existing
// usage site below is unchanged since these stay plain string bindings, just
// no longer const.
let SIG_BG = '\x1b[48;2;0;230;118m';
let SIG_FG = '\x1b[38;2;0;230;118m';
function applyTheme(palette) {
  if (!palette || !palette.signal) return;
  try {
    const { fg, bg } = require('./theme');
    SIG_FG = fg(palette.signal);
    SIG_BG = bg(palette.signal);
  } catch {}
}
const BLACK  = '\x1b[38;2;0;0;0m';
const RED_FG = '\x1b[38;2;230;50;50m';
const ORANGE_FG = '\x1b[38;2;249;115;22m';
// Amber for the middle usage band (60–79%) — sits between SIG green and RED.
const AMBER_FG = '\x1b[38;2;234;179;8m';
const BOLD   = '\x1b[1m';
const RST    = '\x1b[0m';

function at(row, col) { return `\x1b[${row};${col}H`; }

// BMP symbols with default emoji presentation: the outer terminal draws them 2 cells wide.
const EMOJI_PRES_BMP = /^[\u231a\u231b\u23e9-\u23ec\u23f0\u23f3\u25fd\u25fe\u2614\u2615\u2648-\u2653\u267f\u2693\u26a1\u26aa\u26ab\u26bd\u26be\u26c4\u26c5\u26ce\u26d4\u26ea\u26f2\u26f3\u26f5\u26fa\u26fd\u2705\u270a\u270b\u2728\u274c\u274e\u2753-\u2755\u2757\u2795-\u2797\u27b0\u27bf\u2b1b\u2b1c\u2b50\u2b55\u{1f004}\u{1f0cf}\u{1f18e}\u{1f191}-\u{1f19a}]$/u;
function charWidth(char) {
  const cp = char.codePointAt(0);
  if (cp === undefined || /[\u0000-\u001f\u007f-\u009f]/.test(char)) return 0;
  // Variation selectors (U+FE00-FE0F, including VS16 "emoji presentation
  // selector" at U+FE0F) are zero-width combining marks: they never advance
  // the cursor on their own, they only tell the terminal how to RENDER the
  // preceding base character (text-style vs. emoji-style glyph). toolGlyph()
  // appends VS16 after claude's ✳ to nudge terminals toward the same
  // emoji-presentation size 👾/🚀 already render at by default. Without this
  // branch the trailing VS16 falls through to the width-1 default below and
  // desyncs padIconCol()'s width math (the icon would measure 2 cells wide
  // before any padding is even added).
  if (cp >= 0xfe00 && cp <= 0xfe0f) return 0;
  // Korean/CJK and emoji occupy two terminal cells. JavaScript's .length
  // counts UTF-16 code units instead, which caused the footer to wrap.
  if (
    cp >= 0x1100 && (
      cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff)
    )
  ) return 2;
  if (EMOJI_PRES_BMP.test(char)) return 2;
  return 1;
}

// SGR colour sequences (\x1b[...m) occupy zero terminal cells, but charWidth()
// sees their inner bytes ('[', digits, ';', 'm') as ordinary width-1 ASCII.
// Skip whole sequences here so width math and trim boundaries are based on
// visible cells only — the usage-overlay rows and the topBar gauge now carry
// embedded truecolor runs and flow through textWidth()/trimText() unchanged.
// Plain (no-ESC) strings take the exact same code path as before.
const ANSI_SGR = /\x1b\[[0-9;]*m/g;

function stripSgr(text) {
  return text.indexOf('\x1b') === -1 ? text : text.replace(ANSI_SGR, '');
}

function textWidth(text) {
  let width = 0;
  for (const char of stripSgr(text)) width += charWidth(char);
  return width;
}

function trimText(text, width) {
  if (width <= 0) return '';
  if (textWidth(text) <= width) return text;
  if (width === 1) return '…';
  const hasSgr = text.indexOf('\x1b') !== -1;
  let result = '';
  let used = 0;
  let i = 0;
  while (i < text.length) {
    if (hasSgr && text.charCodeAt(i) === 0x1b) {
      ANSI_SGR.lastIndex = i;
      const m = ANSI_SGR.exec(text);
      if (m && m.index === i) {
        // Zero-width: keep the whole sequence, never cut inside it.
        result += m[0];
        i = ANSI_SGR.lastIndex;
        continue;
      }
    }
    const char = String.fromCodePoint(text.codePointAt(i));
    const charCells = charWidth(char);
    if (used + charCells > width - 1) break;
    result += char;
    used += charCells;
    i += char.length;
  }
  // A trimmed coloured string must not leak its last SGR run into whatever
  // the caller paints right after it (padding, borders).
  return result + '…' + (hasSgr ? RST : '');
}

// ── Usage gauge / band-colour helpers ─────────────────────
// Same 60/80 thresholds as launcher.js's bandColor() and the same glyph map as
// runner.js's toolIcon() — both re-implemented locally because the layering
// rule (established in earlier rounds) keeps xtermFrame.js a pure compositor
// with no business-logic requires (and requiring launcher.js would cycle).
const bandFg = (pct) =>
  pct >= 80 ? (BOLD + RED_FG) : pct >= 60 ? AMBER_FG : SIG_FG;

// Same glyph map as runner.js's toolIcon() (re-implemented locally — the
// layering rule keeps xtermFrame.js a pure compositor with no business-logic
// requires, and requiring runner.js from here would cycle since runner.js
// requires xtermFrame.js). Claude's ✳ is coloured with the same ORANGE_FG the
// topBar() header already uses for "✳ CLAUDE CODE" (see the styledLabel
// branch below) — claude's brand colour.
//
// An earlier round used fixed-width ASCII bracket tags ([CL]/[CX]/[AG])
// specifically to dodge a width-measurement risk: 👾/🚀 (U+1F47E/U+1F680)
// are unambiguously double-width per charWidth()'s emoji range, but ✳
// U+2733 is only 1 cell wide by that same table. Mixing 1-cell and 2-cell
// icons in the same leading column would desync the "S ...."/"W ...." gauge
// columns across rows. Rather than reverting to ASCII, pad every icon out to
// a shared ICON_COL_W using textWidth() (the ANSI/CJK-aware width helper
// already used for all alignment math in this file) — no hardcoded
// byte/char count, so this stays correct even if charWidth()'s table changes.
const ICON_COL_W = 2; // widest current icon (👾/🚀) — claude's ✳ (1 cell) pads out to match
// ✳ U+2733 is text-presentation by default in most fonts/terminals — a small
// glyph next to 👾/🚀's full-size colour-emoji presentation, which reads as
// a visible size mismatch even once the column WIDTH is equalised below.
// Appending U+FE0F (VARIATION SELECTOR-16, "emoji presentation selector")
// asks the terminal to render ✳ with its emoji-style glyph instead, closing
// most of that size gap. VS16 is zero-width (see charWidth()'s U+FE00-FE0F
// branch above) so it doesn't change ✳'s measured width — padIconCol() still
// sees a 1-cell icon and pads accordingly. This is a request, not a
// guarantee: presentation-selector support varies by terminal/font, so this
// must be eyeballed in the actual target terminal (see module notes).
const toolGlyph = (command) => {
  switch ((command || '').toLowerCase()) {
    case 'codex': return '👾';
    case 'claude': return ORANGE_FG + '✳️' + RST;
    case 'agy': return '🚀';
    default: return '◈';
  }
};
// Pads a (possibly ANSI-coloured) icon out to ICON_COL_W visible cells, using
// textWidth() so the padding is based on measured width, not char count.
// Centred rather than left-aligned: a narrower icon (currently only claude's
// 1-cell ✳ against the 2-cell 👾/🚀) sits visually mid-column instead of
// hugging the left edge, which reads more like "one icon, column-centred"
// and less like "icon + stray trailing space" next to the full-width ones.
// Extra padding splits floor/ceil (left gets the smaller half) so an odd
// leftover cell is deterministic rather than alternating by icon.
const padIconCol = (icon) => {
  const extra = Math.max(0, ICON_COL_W - textWidth(icon));
  const leftPad = Math.floor(extra / 2);
  const rightPad = extra - leftPad;
  return ' '.repeat(leftPad) + icon + ' '.repeat(rightPad);
};

// Compact, locale-independent reset time. Same rule as launcher.js's
// fmtResetCompact (re-implemented locally — the layering rule forbids
// requiring launcher.js from here): HH:mm today, else M/D HH:mm.
const fmtGaugeReset = (resetsAt) => {
  if (!resetsAt) return '';
  const d = new Date(resetsAt);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  const now = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
};
// Includes seconds (HH:mm:ss) — a bare HH:mm last-measured clock is easy to
// misread as a countdown/reset time rather than "when this was cached".
const fmtGaugeClock = (ts) => {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
// Shared 8-cell gauge bar for BOTH composeUsageRow (overlay) and
// composeGaugeText (topBar) — same glyph, same height, in both places.
//
// Glyph choice: U+25AC BLACK RECTANGLE ("▬"), from the Geometric Shapes
// block, part of Unicode since version 1.1 — an old, near-universally
// supported block (Consolas/Cascadia/DejaVu Sans Mono etc. all carry it),
// unlike the newer "Symbols for Legacy Computing" eighth-block glyphs
// (U+1FB00+) which have patchy font support and risk rendering as tofu on
// some Windows setups. In standard monospace fonts a rectangle glyph draws
// as a horizontal bar roughly VERTICALLY CENTERED within the cell — thinner
// than the full cell height and centered, not bottom-aligned like the
// earlier ▄ (lower-half-block) attempt. charWidth() already treats it as
// width 1 without any change needed: 0x25AC is far below every "wide" range
// in that function, matching Unicode's own EastAsianWidth 'N' Neutral
// classification for this codepoint (25AA..25B1 ; N), so it is reliably
// narrow everywhere — no ambiguous-width risk like the icon fix above.
//
// Filled AND unfilled (track) cells use this SAME glyph — only the colour
// differs (band colour vs a fixed dim grey) — so the bar still shows roughly
// how full it is (the empty portion isn't invisible, unlike a lone
// half-block on a blank background) without mixing two different glyph
// shapes, which would reintroduce the height/shape mismatch these changes
// are fixing.
const GAUGE_GLYPH = '▬';
const TRACK_FG = '\x1b[38;2;110;110;110m';
// Returns filledFg + filled glyphs + TRACK_FG + track glyphs, with NO
// trailing reset/restore code — callers append whatever colour/text comes
// next (composeUsageRow moves straight to a band-coloured "%"; composeGaugeText
// does the same before its header-chrome restore).
const gaugeBarSegment = (pct) => {
  let n = Math.round((pct / 100) * 8);
  // pct can be NaN here (both call sites only check `typeof x === 'number'`,
  // and typeof NaN === 'number'); Math.round(NaN) is NaN, and
  // GAUGE_GLYPH.repeat(NaN) silently returns '' for BOTH the filled and
  // track calls (ToIntegerOrInfinity(NaN) = 0), so the whole bar would
  // vanish instead of just miscounting. Treat NaN the same as 0% — 0 filled,
  // 8 track — matching how the rest of this file already falls back
  // defensively on invalid/missing usage data.
  if (Number.isNaN(n)) n = 0;
  n = Math.max(0, Math.min(8, n));
  // \x1b[22m clears bold/dim ONLY (not colour or background) before the
  // track run. bandFg()'s >=80% band returns BOLD + RED_FG, and SGR bold is
  // sticky — without this, the track (empty) cells in a red-band gauge would
  // inherit bold from the preceding filled run, an inconsistency with every
  // other band's regular-weight track. A bare RST would also clear bold but
  // would additionally drop composeGaugeText's SIG_BG background (this
  // function returns a MID-row fragment, not a restore point), punching a
  // default-background hole in the header — so only bold is cleared here.
  return `${bandFg(pct)}${GAUGE_GLYPH.repeat(n)}\x1b[22m${TRACK_FG}${GAUGE_GLYPH.repeat(8 - n)}`;
};

// One usage-overlay row: icon + tool/session key + band-coloured gauges, with
// the same tiered width fallback discipline as composeGaugeText below —
// tier 1: gauges + resets + last-measured clock; tier 2: drop the clock;
// tier 3: drop the reset times; tier 4: single gauge. The smallest tier is
// returned even when over budget (a row must never vanish); composite()'s
// ANSI-aware trimText() then ellipsises the rare still-too-narrow case.
function composeUsageRow(toolCommand, sessionKey, data, budget) {
  const icon = toolGlyph(toolCommand);
  // padIconCol() equalises the icon column width (see toolGlyph's comment
  // above) so the gauge columns that follow stay aligned across rows with
  // different icons.
  const prefix = `${padIconCol(icon)} ${toolCommand}/${sessionKey}`;
  if (!data || (!data.session && !data.weekly)) return `${prefix}: 데이터 없음`;
  const sWin = data.session;
  const wWin = data.weekly;
  const sPct = sWin && typeof sWin.usedPercent === 'number' ? Math.round(sWin.usedPercent) : null;
  const wPct = wWin && typeof wWin.usedPercent === 'number' ? Math.round(wWin.usedPercent) : null;
  if (sPct == null && wPct == null) {
    const pctOf = w => (w && typeof w.usedPercent === 'number') ? `${Math.round(w.usedPercent)}%` : '--';
    return `${prefix}: 세션 ${pctOf(sWin)} · 주간 ${pctOf(wWin)}`;
  }
  // Labeled reset time ("rst HH:mm") — bare parens read as ambiguous
  // (measured-at vs resets-at). Shortened from composeGaugeText's "reset at"
  // label: this overlay row's budget is hard-capped by the ~66-col overlay
  // box (composite()'s boxW = min(width-4, 70)) regardless of terminal width,
  // so "reset at" structurally never fit tier 1 for realistic session keys;
  // composeGaugeText now uses the same "rst" label (unified across both).
  const seg = (lbl, pct, reset) =>
    `${lbl} ${gaugeBarSegment(pct)} ${bandFg(pct)}${pct}%${RST}${reset ? ` rst ${reset}` : ''}`;
  const sesReset = sWin ? fmtGaugeReset(sWin.resetsAt) : '';
  const wkReset  = wWin ? fmtGaugeReset(wWin.resetsAt) : '';
  const sesFull = sPct != null ? seg('S', sPct, sesReset) : '';
  const wkFull  = wPct != null ? seg('W', wPct, wkReset) : '';
  const sesCore = sPct != null ? seg('S', sPct, '') : '';
  const wkCore  = wPct != null ? seg('W', wPct, '') : '';
  const clock = fmtGaugeClock(data.timestamp);
  const join = parts => parts.filter(Boolean).join(' ');
  const fits = str => textWidth(str) <= budget;
  const t1 = join([prefix, sesFull, wkFull, clock ? `⏱ at ${clock}` : '']);
  if (fits(t1)) return t1;
  const t2 = join([prefix, sesFull, wkFull]);
  if (fits(t2)) return t2;
  const t3 = join([prefix, sesCore, wkCore]);
  if (fits(t3)) return t3;
  return join([prefix, sesCore || wkCore]);
}

// The topBar gauge string: band-coloured bars/percentages using the SAME
// gaugeBarSegment() glyph as composeUsageRow's overlay rows (both now share
// one visual height/shape — see the glyph comment above), chromed with the
// header's own SIG_BG/BLACK (not a separate toned-down background — an
// earlier round tried dimming the gauge's own background to de-emphasise it,
// but a dimmed FULL-HEIGHT block still reads as visually "as tall" as the
// header; the fix that actually works is the centered, sub-full-height
// gaugeBarSegment glyph, so the background here just matches the header it
// sits in). No BOLD except inside the >=80% band (bandFg's own bold-red,
// same as composeUsageRow — an explicit RST at the very start also clears
// whatever BOLD the OUTER topBar() wrapping already turned on before this
// string begins, otherwise the gauge would render bold regardless of what
// colour codes are embedded here). Tier fallback against `budget` is
// unchanged from the previous version: 1) gauges+%+resets(+clock if roomy)
// → 2) gauges+% → 3) one gauge → 4) ''. textWidth() is ANSI-aware, so
// coloured candidates measure by visible cells.
function composeGaugeText(cached, budget) {
  const sWin = cached.session;
  const wWin = cached.weekly;
  const sPct = sWin && typeof sWin.usedPercent === 'number' ? Math.round(sWin.usedPercent) : null;
  const wPct = wWin && typeof wWin.usedPercent === 'number' ? Math.round(wWin.usedPercent) : null;
  // After a band-coloured (and possibly bold) run, restore the header's own
  // chrome rather than plain RST: RST alone would drop SIG_BG and punch a
  // default-background hole in the middle of the row.
  const restore = RST + SIG_BG + BLACK;
  const seg = (lbl, pct) => `${lbl} ${gaugeBarSegment(pct)} ${bandFg(pct)}${pct}%${restore}`;
  const sesCore = sPct != null ? seg('S', sPct) : '';
  const wkCore  = wPct != null ? seg('W', wPct) : '';
  const sesReset = sWin ? fmtGaugeReset(sWin.resetsAt) : '';
  const wkReset  = wWin ? fmtGaugeReset(wWin.resetsAt) : '';
  const fits = str => textWidth(str) <= budget;
  // RST first: clears the BOLD that topBar()'s outer SIG_BG+BLACK+BOLD wrap
  // already turned on before this string is spliced in.
  const wrap = str => RST + SIG_BG + BLACK + str + RST;

  // Tier 1: both gauges + % + labeled reset times (+ optional last-cached
  // clock). "rst" / "⏱ at" match composeUsageRow's overlay rows exactly
  // (unified label across both places); the SES/WK segments are joined with
  // " | " instead of a plain double-space for a clearer visual split.
  if (sesCore && wkCore) {
    const t1 = `${sesCore}${sesReset ? ` rst ${sesReset}` : ''} | ${wkCore}${wkReset ? ` rst ${wkReset}` : ''}`;
    if (fits(t1)) {
      const clock = cached.timestamp ? fmtGaugeClock(cached.timestamp) : '';
      if (clock && (budget - textWidth(t1)) > 15) {
        const withClock = `${t1} · ⏱ at ${clock}`;
        if (fits(withClock)) return wrap(withClock);
      }
      return wrap(t1);
    }
    // Tier 2: both gauges + % only.
    const t2 = `${sesCore} | ${wkCore}`;
    if (fits(t2)) return wrap(t2);
  }
  // Tier 3: session gauge + % only (fall back to weekly if session absent).
  if (sesCore && fits(sesCore)) return wrap(sesCore);
  if (!sesCore && wkCore && fits(wkCore)) return wrap(wkCore);
  // Tier 4: nothing fits.
  return '';
}

// ── Bar strings (identical output to lib/wrapper.js) ──────
// 이 프로세스의 인스턴스 식별자("<label> #<pid>") — messaging 수신자 목록이
// 쓰는 문자열(registry.selfIdentity().display)과 동일하다. 하단바 Workspace
// 우측에 박아두면 여러 void 터미널 중 어느 것이 수신자 목록의 어느 항목인지
// 눈으로 매칭할 수 있다(100개여도 pid 로 특정 가능). registry 없으면 조용히
// 생략(fail-open). pid/hostname 은 프로세스 수명 동안 불변이라 1회만 메모한다.
let _instanceTag;
function instanceTag() {
  if (_instanceTag !== undefined) return _instanceTag;
  try { _instanceTag = require('./messaging/registry').selfIdentity().display || null; }
  catch { _instanceTag = null; }
  return _instanceTag;
}

function topBar(cols, label, modeHint) {
  label = trimText(label, Math.max(1, cols - textWidth(' Wrapper >_   ')));
  const plainLeft = ` Wrapper >_  ${label} `;
  // Keep the Claude mark warm without colouring the tool name or breaking
  // terminal column calculations with ANSI escape sequences.
  const styledLabel = label.startsWith('✳ ')
    ? ORANGE_FG + '✳' + BLACK + label.slice('✳'.length)
    : label;
  const left = ` Wrapper >_  ${styledLabel} `;
  const tabsWidth = Math.max(0, cols - textWidth(plainLeft) - 1);
  const tabText = trimText(modeHint || '', tabsWidth);
  // tabText may carry its own SGR runs (the usage gauge re-applies SIG_BG/
  // BLACK itself and ends in RST — see composeGaugeText); textWidth/trimText
  // are ANSI-aware so the padding math below stays based on visible cells.
  // The header style is re-asserted after tabText so the trailing pad keeps
  // the signature-green bar unbroken with no default-background gap.
  const pad = ' '.repeat(Math.max(0, cols - textWidth(plainLeft) - textWidth(tabText)));
  return SIG_BG + BLACK + BOLD + left + tabText + RST
    + SIG_BG + BLACK + BOLD + pad + RST;
}

// Keeps the TAIL of `text` (the interesting end of a path) within `width`
// cells, prefixed with '…'. Cuts on code points and measures with charWidth, so
// Korean / emoji are never split or miscounted.
function tailText(text, width) {
  if (width <= 0) return '';
  if (textWidth(text) <= width) return text;
  let out = '';
  let used = 1; // the ellipsis
  for (const ch of Array.from(text).reverse()) {
    const w = charWidth(ch);
    if (used + w > width) break;
    out = ch + out;
    used += w;
  }
  return '…' + out;
}

// Never wider than `cols` display cells: a row that overflowed would autowrap on
// the last screen row, scroll the whole frame up one line and shift every
// content row off its mouse coordinates. Shrink order: workspace path (tail kept),
// then the instance tag, then the centre hint, then the "Workspace:" label.
function bottomBar(cols, helpText = '') {
  const time = new Date().toTimeString().slice(0, 8);
  const cwd   = process.cwd();
  const idTag = instanceTag();
  const right = ` ${time} `;
  let label = ' Workspace: ';
  let idStr = idTag ? `[${idTag}] ` : '';
  let hint  = helpText || 'VOID//ai-launcher';
  const MIN_CWD = 12;
  const room = () => cols - textWidth(label) - textWidth(idStr) - textWidth(right) - 2 - (hint ? textWidth(hint) + 2 : 0);
  if (room() < MIN_CWD) idStr = '';
  if (room() < MIN_CWD) hint = '';
  if (room() < MIN_CWD) label = ' ';
  const cwdS = tailText(cwd, Math.max(1, room()));
  const left  = `${label}${cwdS}  ${idStr}`;
  const avail = Math.max(0, cols - textWidth(left) - textWidth(right));
  const mid   = trimText(hint, avail);
  const midWidth = textWidth(mid);
  const lpad  = Math.max(0, Math.floor((avail - midWidth) / 2));
  const rpad  = Math.max(0, avail - midWidth - lpad);
  const bar = SIG_BG + BLACK + BOLD
    + left + ' '.repeat(lpad) + RED_FG + mid + BLACK + ' '.repeat(rpad) + right + RST;
  // Last resort (tiny terminals): the pieces above cannot fit at all.
  return textWidth(bar) > cols ? SIG_BG + BLACK + BOLD + trimText(stripSgr(bar), cols) + RST : bar;
}

// ── Frame layout (mirrors lib/wrapper.js) ─────────────────
const DEFAULT_HPAD = 2;
const DEFAULT_VPAD = 1;

function computeMargins(cols, rows, hpad, vpad) {
  const topM   = 2 + vpad;
  const botM   = rows - 1 - vpad;
  // Content spans the full physical width — no left/right border column, no
  // hpad gap (hpad is accepted for signature compatibility but ignored
  // here). composite()'s row loop relies on the child's own soft line-wraps
  // matching the REAL outer terminal's auto-wrap boundary column-for-column
  // so a multi-line drag-select copies as one flowing line instead of a
  // newline-per-row block; that only holds when content width == cols, with
  // nothing reserved on either side.
  const leftM  = 1;
  const rightM = cols;
  return { topM, botM, leftM, rightM };
}

function ptyDims(cols, rows, hpad, vpad) {
  const { topM, botM, leftM, rightM } = computeMargins(cols, rows, hpad, vpad);
  return {
    ptyrows: Math.max(1, botM - topM + 1),
    ptycols: Math.max(1, rightM - leftM + 1),
  };
}

// ── Per-cell SGR fidelity ─────────────────────────────────
// Build the SGR parameter list for a single @xterm/headless IBufferCell,
// covering the full attribute set (the spike only carried inverse+bold).
// Returns a canonical "\x1b[...m" string, or RST when the cell is plain.
function cellSgr(cell) {
  const params = [];

  // Foreground
  if (cell.isFgRGB()) {
    const v = cell.getFgColor();
    params.push(38, 2, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
  } else if (cell.isFgPalette()) {
    params.push(38, 5, cell.getFgColor() & 0xff);
  } // default fg → emit nothing (reset baseline is default)

  // Background
  if (cell.isBgRGB()) {
    const v = cell.getBgColor();
    params.push(48, 2, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
  } else if (cell.isBgPalette()) {
    params.push(48, 5, cell.getBgColor() & 0xff);
  } // default bg → emit nothing

  if (cell.isBold())          params.push(1);
  if (cell.isDim())           params.push(2);
  if (cell.isItalic())        params.push(3);
  if (cell.isUnderline())     params.push(4);
  if (cell.isBlink())         params.push(5);
  if (cell.isInverse())       params.push(7);
  if (cell.isInvisible())     params.push(8);
  if (cell.isStrikethrough()) params.push(9);

  if (params.length === 0) return RST;
  // Reset first so no stale attribute (bold/color) from a prior run leaks in,
  // then apply this cell's exact style.
  return RST + '\x1b[' + params.join(';') + 'm';
}

// ── Compositor: render the parsed buffer inside void chrome ─
// Reads buffer.active cell-by-cell (buffer.active follows the alt-screen
// automatically on ?1049h) and returns a full physical-screen ANSI string.
// voidPersistent/switchCursor: void-persistent phase-1 account-switch seam.
// Both default to null/undefined for every existing caller, so composite()'s
// output is byte-identical unless a caller explicitly opts in via
// runXtermWrapped's opts.voidPersistent (see below). Phase 2 (auto-mode)
// would extend voidPersistent with its own fields here — not started.
function composite(term, cols, rows, hpad, vpad, label, helpText, panelOpen = false, panelSubView = null, subViewData = null, modeHint = null, voidPersistent = null, switchCursor = null, hasMessaging = false, mailListCursor = null, hasOmniModels = false, modelListCursorForPaint = null, selection = null, hasSessionSwitch = false, switchBar = null, hasReboot = false) {
  const { topM, botM, leftM, rightM } = computeMargins(cols, rows, hpad, vpad);
  const buf = term.buffer.active;
  const width = rightM - leftM + 1;
  const contentRows = Math.max(1, botM - topM + 1);

  let s = '\x1b[?25l';        // hide cursor during repaint (kill flicker)
  s += '\x1b[r';             // drop any scroll region the child requested
  s += '\x1b[?7l' + at(1, 1) + topBar(cols, label, modeHint) + '\x1b[?7h'; // chrome never autowraps; child rows below still do

  // vpad padding rows (top + bottom) are pure blank filler now — no border
  // rail (see below for why content rows carry none either).
  for (let r = 2; r < topM; r++) s += at(r, 1) + '\x1b[K';
  for (let r = botM + 1; r <= rows - 1; r++) s += at(r, 1) + '\x1b[K';

  // Content spans the full physical width edge-to-edge (computeMargins:
  // leftM=1, rightM=cols) — no left/right border glyph, no hpad gap. Both
  // used to be drawn by CUP-ing to column 1/cols on EVERY row, but that
  // absolute cursor jump erases a real terminal's own "this row is a
  // soft-wrapped continuation of the previous one" tracking (DECAWM sets
  // that only on a genuine, unforced auto-wrap; any explicit positioning
  // clears it). Losing that tracking is why a multi-line drag-select across
  // a wrapped paragraph used to paste as one hard "line" per physical row,
  // each with Claude Code's own bullet-continuation indent still glued to
  // the front of it, even after the earlier trailing-space cleanup.
  //
  // Fix: walk the buffer in "runs" of rows that @xterm/headless already
  // marked as one soft-wrapped logical line (line.isWrapped — set by the
  // very same auto-wrap that fired when the child filled a row to its own
  // ptycols width, which now equals this row's full `width`==`cols`). Only
  // CUP once at a run's start; every row inside the run prints the full
  // width with no repositioning after it, so hitting column `cols` triggers
  // the REAL outer terminal's own auto-wrap into the next row — identical
  // to what a natural, unwrapped terminal session would have done. Only the
  // run's last row (the one that doesn't continue) gets the trailing-blank
  // ECH trim, since only there does the line genuinely end.
  let y = 0;
  while (y < contentRows) {
    s += at(topM + y, 1);

    let prevSgr = null;
    let ry = y;
    for (;;) {
      const line = buf.getLine(buf.viewportY + ry);
      const nextLine = ry + 1 < contentRows ? buf.getLine(buf.viewportY + ry + 1) : null;
      const continues = !!(nextLine && nextLine.isWrapped);

      let printWidth;
      if (continues) {
        // A row that wraps into the next one was necessarily filled to the
        // full width when the child wrote it — auto-wrap cannot fire
        // otherwise. Print it whole so hitting column `cols` here wraps the
        // outer terminal the same way.
        printWidth = width;
      } else {
        // Find the rightmost column that actually carries content (a
        // non-space char, or a space under a non-default SGR — e.g. a
        // highlighted bar). Cells past this point are erased with ECH below
        // instead of printed as literal ' ' — a real terminal treats a
        // printed blank as genuine content a drag-select captures, but
        // excludes an ECH-erased cell the same way it excludes a column the
        // app simply never wrote to.
        printWidth = 0;
        if (line) {
          for (let x = width - 1; x >= 0; x--) {
            const cell = line.getCell(x);
            if (!cell || cell.getWidth() === 0) continue;
            const ch = cell.getChars();
            const isDefaultBlank = (ch === '' || ch === ' ') && cellSgr(cell) === RST;
            if (!isDefaultBlank) { printWidth = x + 1; break; }
          }
        }
      }

      // Wrapper-owned selection (mouseCopy.js): inverse-video the selected span.
      const span = selection ? selectionSpan(buf, selection.a, selection.b, buf.viewportY + ry, width) : null;
      let body = '';
      if (line) {
        for (let x = 0; x < printWidth; x++) {
          const cell = line.getCell(x);
          if (!cell) { body += ' '; prevSgr = null; continue; }
          // Trailing cell of a wide (CJK) glyph: width 0, already covered by
          // the preceding double-width char. Emit nothing so alignment holds.
          if (cell.getWidth() === 0) continue;
          let ch = cell.getChars();
          if (ch === '') ch = ' ';
          let sgr = cellSgr(cell);
          if (span && x >= span[0] && x < span[1]) sgr += cell.isInverse() ? '\x1b[27m' : '\x1b[7m';
          if (sgr !== prevSgr) { body += sgr; prevSgr = sgr; }
          body += ch;
        }
      }
      s += body;

      if (!continues) {
        s += RST;
        // Blank last row of a run: nothing was printed, so the outer cursor is still parked (pending wrap) at the END of
        // the previous row and ECH would erase there, leaving this row's old text on screen (ConPTY joins rows this way often).
        if (printWidth === 0 && ry > y) s += at(topM + ry, 1);
        const trailing = width - printWidth;
        if (trailing > 0) s += `\x1b[${trailing}X`;
        break;
      }
      // Continuation row: leave the cursor exactly where the auto-wrap put
      // it — no CUP, no reset-then-jump — so the boundary reads as a soft
      // wrap to the outer terminal, not a hard newline.
      ry++;
    }
    y = ry + 1;
  }

  if (panelOpen) {
    // Multi-line sub-overlay (help / usage): a bordered box centered over the
    // content area. Drawn AFTER the per-row content loop so it overlays the
    // already-painted cells; because every repaint fully redraws all cells
    // (see the "no stale cells" comment above), the overlay disappears
    // naturally on the next repaint once panelSubView returns to null.
    if (panelSubView && Array.isArray(subViewData)) {
      const boxW = Math.min(width - 4, 70);
      const boxH = Math.min(contentRows - 4, 16, subViewData.length + 2);
      if (boxW >= 10 && boxH >= 3) {
        const boxTop  = topM + Math.max(0, Math.floor((contentRows - boxH) / 2));
        const boxLeft = leftM + Math.max(0, Math.floor((width - boxW) / 2));
        const innerW  = boxW - 2;
        const MAIL_TITLES = {
          mail: ' 메일함 ', 'mail-inbox': ' 수신함 ', 'mail-detail': ' 메시지 ',
          'mail-send': ' 받는 사람 선택 ', 'mail-send-seedtype': ' 종류 선택 ',
          'mail-send-task': ' 태그 선택 ', 'mail-send-session': ' 공유할 세션 선택 ',
          'mail-send-compose': ' 메시지 작성 ',
          'mail-accept-session': ' 이관받을 세션 선택 ', 'mail-accept-confirm': ' 메시지 수락 ',
        };
        const title   = panelSubView === 'usage' ? ' 사용량 '
          : panelSubView === 'switch' ? ' 계정 전환 '
          : panelSubView === 'sswitch-confirm' ? ' 응답 중 '
          : panelSubView === 'sswitch-soft' ? ' 로그인 전환 (soft) '
          : panelSubView === 'omni-model-list' ? ' Model '
          : MAIL_TITLES[panelSubView] ? MAIL_TITLES[panelSubView]
          : ' 도움말 ';
        const titleText = trimText(title, Math.max(1, innerW - 1));
        const ruleW = Math.max(0, innerW - 1 - textWidth(titleText));
        s += at(boxTop, boxLeft) +
          SIG_FG + '┌─' + RST + BOLD + titleText + RST +
          SIG_FG + '─'.repeat(ruleW) + '┐' + RST;
        for (let i = 0; i < boxH - 2; i++) {
          const raw = subViewData[i] != null ? String(subViewData[i]) : '';
          const lineText = trimText(raw, Math.max(0, innerW - 2));
          const pad = ' '.repeat(Math.max(0, innerW - 2 - textWidth(lineText)));
          // 'switch' subview: highlight the cursor row so the S-key list reads
          // as a selectable menu, not static text (help/usage stay plain).
          // 'mail' / 'mail-inbox' / 'mail-send' (M-key mailbox, Phase A) reuse
          // the same highlight treatment via mailListCursor, kept as a separate
          // param from switchCursor so the void-persistent switch subview's own
          // cursor state is never touched by this addition.
          // 'omni-model-list' (Alt+M, void-omni-persistent): same treatment via
          // modelListCursorForPaint, which the caller has already translated
          // from a selectable-entry index into the actual rendered line index
          // (skipping '── combo ──' header lines) — this function has no access
          // to the raw selectable list itself, only the resolved line index.
          const isCursorRow = (panelSubView === 'switch' && switchCursor === i)
            || (['mail', 'mail-inbox', 'mail-send', 'mail-send-seedtype', 'mail-send-session', 'mail-accept-session'].includes(panelSubView) && mailListCursor === i)
            || (panelSubView === 'omni-model-list' && modelListCursorForPaint === i);
          s += at(boxTop + 1 + i, boxLeft) +
            SIG_FG + '│' + RST + (isCursorRow ? SIG_BG + BLACK : '') + ' ' + lineText + pad + ' ' + RST + SIG_FG + '│' + RST;
        }
        s += at(boxTop + boxH - 1, boxLeft) +
          SIG_FG + '└' + '─'.repeat(innerW) + '┘' + RST;
      }
    }

    // Keep controls outside the child terminal. The footer-side padding row
    // avoids shrinking or overwriting the CLI's own bottom line.
    // M-key mailbox (Phase A) sub-views each get their own hint string, same
    // treatment as 'switch'. '[a] accept' (Phase B) is wired for 'mail-inbox'
    // and 'mail-detail', which pop the 'mail-accept-confirm' double-confirm
    // subview handled just below.
    const panelLabel = panelSubView === 'sswitch' && switchBar
      ? switchBar
      : panelSubView === 'reboot'
      ? ' Control Panel  ·  R: 재기동 — Enter: 이 프로세스 · a: 모든 void · Esc: 취소 '
      : panelSubView === 'switch'
      ? ' Control Panel  ·  ↑/↓: 이동  ·  Enter: 전환  ·  Esc: 패널로 복귀 '
      : panelSubView === 'sswitch-confirm'
      ? ' Control Panel  ·  Enter: 중단하고 전환  ·  Esc: 취소 '
      : panelSubView === 'sswitch-soft'
      ? ' Control Panel  ·  Enter: 로그인 전환  ·  Esc: 취소 '
      : panelSubView === 'mail'
      ? ' Control Panel  ·  ↑/↓: 이동  ·  Enter: 선택  ·  Esc: 패널로 복귀 '
      : panelSubView === 'mail-inbox'
      ? ' Control Panel  ·  ↑/↓: 이동  ·  Space: 선택  ·  Enter: 열기  ·  a: 승락  ·  r: 읽음  ·  d: 삭제  ·  c: 비우기  ·  Esc: 뒤로 '
      : panelSubView === 'mail-detail'
      ? ' Control Panel  ·  a: 승락  ·  d: 삭제  ·  Esc: 뒤로 '
      : panelSubView === 'mail-send'
      ? ' Control Panel  ·  ↑/↓: 이동  ·  Enter: 선택  ·  Esc: 뒤로 '
      : panelSubView === 'mail-send-seedtype'
      ? ' Control Panel  ·  ↑/↓: 이동  ·  Enter: 선택  ·  Esc: 뒤로 '
      : panelSubView === 'mail-send-task'
      ? ' Control Panel  ·  ↑/↓: 태그 순환  ·  입력: 직접 작성  ·  Enter: 확인  ·  Esc: 뒤로 '
      : panelSubView === 'mail-send-session'
      ? ' Control Panel  ·  ↑/↓: 이동  ·  Enter: 선택  ·  Esc: 뒤로 '
      : panelSubView === 'mail-send-compose'
      ? ' Control Panel  ·  Enter: 전송  ·  Esc: 취소 '
      : panelSubView === 'mail-accept-session'
      ? ' Control Panel  ·  ↑/↓: 이동  ·  Enter: 선택  ·  Esc: 취소 '
      : panelSubView === 'mail-accept-confirm'
      ? ' Control Panel  ·  Enter: 승락  ·  Esc: 취소 '
      : panelSubView
      ? ' Control Panel  ·  Esc / Enter: 패널로 복귀 '
      // voidPersistent (void-persistent, phase 1): appends the S-key hint only
      // when the caller opted in — undefined/null leaves this string unchanged.
      // hasMessaging (Phase A, first-class): appends the M-key hint whenever
      // lib/messaging loaded successfully — no void-persistent flag needed.
      : ' Control Panel  ·  H: 도움말  ·  U: 사용량  ·  Enter: 홈으로 복귀  ·  Ctrl+\\ / Esc: 패널 닫기 '
        + (voidPersistent ? '  ·  S: 계정 전환 ' : hasSessionSwitch ? '  ·  S: 세션 전환 ' : '')
        + (hasReboot ? '  ·  R: 재기동 ' : '')
        + (voidPersistent ? `  ·  X: 자동 모드 [${voidPersistent.autoMode ? 'ON' : 'OFF'}] ` : '')
        // M always means messaging, unconditionally, whenever lib/messaging
        // loaded — restored to its pre-omni-persistent behavior (see Part 1 of
        // the void-omni-persistent Phase 2 revert: M is no longer overridden).
        + (hasMessaging ? '  ·  M: 메시징 ' : '')
        // Alt+M (void-omni-persistent, Phase 2): a SEPARATE, additive hint —
        // shown alongside 'M: 메시징' (not instead of it) whenever the caller
        // opted in via opts.omniPersistentModels.
        + (hasOmniModels ? '  ·  Alt+M: Model ' : '');
    // A one-row fieldset: its green top edge distinguishes the control area
    // without taking a second row away from the child terminal.
    // 세션 전환 바는 SGR(녹색 선택기/흐림)을 담고 있어 trimText(문자 수 기준)를 쓰지 않는다. 넘치면 서식을 버리고 자른다.
    const panelText = panelSubView === 'sswitch' && switchBar && textWidth(panelLabel) <= width - 3
      ? panelLabel : trimText(stripSgr(panelLabel), Math.max(1, width - 3));
    const ruleWidth = Math.max(0, width - 3 - textWidth(panelText));
    s += '\x1b[?7l' + at(rows - 1, 1) +
      SIG_FG + '┌─' + RST + BOLD + panelText + RST +
      SIG_FG + '─'.repeat(ruleWidth) + '┐' + RST + '\x1b[?7h';
  }

  s += '\x1b[?7l' + at(rows, 1) + bottomBar(cols, helpText) + '\x1b[?7h';

  // Place the real hardware cursor where the child put it, mapped into the
  // interior frame, and re-show it.
  const cy = Math.min(topM + buf.cursorY, topM + contentRows - 1);
  const cx = leftM + buf.cursorX;
  s += at(cy, cx) + '\x1b[?25h';
  return s;
}

// ── Mailbox "accept" prompt builder (Phase A — legacy) ───────────
// Superseded internally by lib/messaging/resumeFork.js's acceptSeed()/
// buildMsgAcceptPrompt() (Phase B): entry.file is no longer a filesystem path
// (it's store.js's opaque `${targetId}::${entryId}` handle), so this
// path-shaped helper no longer has a meaningful input inside runXtermWrapped.
// Left in place + exported for back-compat only — nothing in this file calls
// it anymore.
function buildMailAcceptPrompt(absPath) {
  return `'${absPath}' 메시지를 읽어줘`;
}

// ── mail 'resume' accept 즉시-재시작 seam — 순수 헬퍼 ────────────────────
// req = { configDir, resumeSessionId, cwd, landingName } (resumeFork.acceptSeed()
// 의 'switch' directive 를 mail-accept-confirm 이 landingName 만 더해 감싼 것).
// originalTool/originalLabel 은 이번 세션을 처음 열 때 쓰였던 그 인자들
// (runXtermWrapped 의 최상위 클로저 변수 tool/label — 매 반복마다 다시 이걸
// 기준으로 계산해야 이전 --resume 조각이 누적되지 않는다).
//
// env 자체는 여기서 만들지 않는다 — CLAUDE_CONFIG_DIR 만 덮어쓴 얕은 복제는
// 호출부(runXtermWrapped)에서 한다(원본 env 오브젝트 전체를 이 헬퍼가 알 필요는
// 없음). node-pty/@xterm/headless 를 전혀 건드리지 않는 순수 함수라 유닛
// 테스트에서 이 파일을 그냥 require 해도(node-pty 미설치 환경이라도) 안전하다.
function buildMailRestartTool(originalTool, req) {
  if (!req) return null;
  const baseArgs = (originalTool && originalTool.args) || [];
  const args = req.resumeSessionId ? [...baseArgs, '--resume', req.resumeSessionId] : [...baseArgs];
  return { command: originalTool && originalTool.command, args };
}

function buildMailRestartLabel(originalLabel, req) {
  if (!req || !req.landingName) return originalLabel;
  return `${originalLabel}  → [${req.landingName}]`;
}

// Opt-in entry-path tracer (VOID_DEBUG_KEYS=1): logs every early-return branch
// of runXtermWrapped so we can tell whether it's even reached, vs. silently
// falling back to runWrapped/spawnSync (neither of which support PgUp/PgDn).
let entryDebugLog = null;
if (process.env.VOID_DEBUG_KEYS === '1') {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const logPath = path.join(os.tmpdir(), 'void-key-debug.log');
  entryDebugLog = msg => { try { fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`); } catch {} };
}

async function runXtermWrappedOnce(tool, env, label, opts = {}) {
  if (entryDebugLog) entryDebugLog(`runXtermWrapped ENTER tool=${tool && tool.command}`);
  require('./bootScreen').step('모듈 로드 (node-pty/xterm)');
  const storage = require('./storage'); // used by the mail send/accept flows to list/resolve the sender's own sessions
  let pty;
  try { pty = require('node-pty'); }
  catch (e) {
    if (entryDebugLog) entryDebugLog(`EXIT: require('node-pty') failed: ${e.message}`);
    return false;
  }

  let Terminal;
  try { ({ Terminal } = require('@xterm/headless')); }
  catch (e) {
    if (entryDebugLog) entryDebugLog(`EXIT: require('@xterm/headless') failed: ${e.message}`);
    return false;
  }

  const canSetRawMode = typeof process.stdin.setRawMode === 'function';
  const hasNativeTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (entryDebugLog) {
    entryDebugLog(`isTTY stdin=${process.stdin.isTTY} stdout=${process.stdout.isTTY} canSetRawMode=${canSetRawMode}`);
  }
  if (!hasNativeTty) {
    if (entryDebugLog) entryDebugLog('EXIT: hasNativeTty=false');
    return false;
  }

  const hpad = typeof opts.hpad === 'number' ? opts.hpad : DEFAULT_HPAD;
  const vpad = typeof opts.vpad === 'number' ? opts.vpad : DEFAULT_VPAD;
  const liveBars = opts.liveBars !== false;
  const toolCommand = String(tool.command || '').toLowerCase();
  // Full-screen CLIs do not all negotiate mouse input the same way. Claude
  // enables DEC mouse reporting itself, while Codex expects its host terminal
  // to provide mouse events. If Codex is left in the outer terminal's
  // alternate-scroll mode, a wheel turn is converted to Up/Down key presses
  // before the wrapper can relay it.
  // Windows ConPTY swallows the child's mouse DECSETs (1000-1006; it only reports 9001h/1004h), so the wrapper can never
  // learn that claude enabled mouse tracking → child-owned routing is unobservable there. claude gets wrapper-owned
  // selection (like codex/agy); lost: claude's own click handling, which ConPTY would not deliver anyway (wheel → PgUp/PgDn, see onStdin).
  const isClaude = /^claude(\.exe)?$/.test(toolCommand);
  const inputProfile = getInputProfile(toolCommand, { forceWrapperMouse: opts.forceWrapperMouse || (process.platform === 'win32' && isClaude) });
  // Ctrl+Space는 Windows 터미널/IME에서 가로채므로 실제 전달되는 Ctrl+\\만
  // 패널 호출 키로 사용한다. 홈 복귀는 패널 안에서만 가능하다.
  const helpText = 'Ctrl+\\: 컨트롤 패널';

  let cols = process.stdout.columns || 80;
  let rows = process.stdout.rows    || 24;
  if (rows < 8 || cols < 20) {
    if (entryDebugLog) entryDebugLog(`EXIT: too small rows=${rows} cols=${cols}`);
    return false;
  }

  let panelOpen = false;
  // null | 'help' | 'usage' | 'switch' | 'mail' | 'mail-inbox' | 'mail-detail'
  // | 'mail-send' | 'mail-send-compose' | 'mail-accept-confirm'
  let panelSubView = null;
  let subViewData = null;   // string[] rendered by the active sub-overlay
  let usageEntries = null;  // parallel target list for the 'usage' overlay rows

  // ── void-persistent account switcher (phase 1 manual + phase 2 auto) ─────
  // opts.voidPersistent is undefined for every existing caller (runner.js's
  // runTool never sets it), so switchCursor/onControlAction/restartSignal stay
  // inert and composite()'s output is unchanged for those callers. Only
  // lib/void-persistent/switchProfile.js's runVoidPersistentSession opts in.
  const voidPersistent = opts.voidPersistent || null;
  // ── void-omni-persistent model list (Phase 1, read-only) ─────────────────
  // opts.omniPersistentModels is undefined for every existing caller (only
  // lib/void-persistent/omniProfile.js's runOmniPersistentSession, via
  // runner.js's wrapOpts, opts in), so this stays inert and every branch it
  // gates below is unchanged for those callers.
  const omniPersistentModels = opts.omniPersistentModels || null;
  // 세션 전환(lib/sessionSwitch.js createSwitcher): runner.js 가 공유 저장소를 쓰는 claude 네임드 세션에만 넣는다.
  // 없으면 아래 S 키/자동 전환 훅이 전부 비활성 — 기존 동작과 동일. voidPersistent(옛 계정 전환)가 있으면 그쪽이 S 키를 쓴다.
  const sessionSwitch = (!opts.voidPersistent && opts.sessionSwitch) || null;
  // 재기동(R): runner.js 가 재기동 가능한 claude 네임드 세션에만 넣는다(lib/voidReboot.js). 상태줄 문구는 paint 가 읽는다.
  const reboot = (!opts.voidPersistent && opts.reboot) || null;
  let rebootStatus = '';
  const onControlAction = typeof opts.onControlAction === 'function' ? opts.onControlAction : null;
  const restartSignal = opts.restartSignal || null;
  // Mail 'resume' accept 즉시-재시작 seam. opts.voidPersistent/onControlAction/
  // restartSignal(위)과는 완전히 독립적이다 — 이 필드는 오직 이 파일 맨 아래의
  // 얇은 루프 래퍼 runXtermWrapped 만 채워 넣는다(외부 호출부인 runner.js/
  // switchProfile.js 는 이 필드의 존재조차 모른다). 매 반복마다 새 박스를
  // 넘기므로 이전 호출의 요청이 다음 호출로 새는 일도 없다.
  const mailRestartSignal = opts.__mailRestartSignal || null;
  let switchCursor = voidPersistent && typeof voidPersistent.activePoolIndex === 'number' && voidPersistent.activePoolIndex >= 0
    ? voidPersistent.activePoolIndex : 0;
  // ── void-omni-persistent model list (Phase 2, Alt+M, selectable) ─────────
  // modelListCursor indexes into modelListSelectable (NOT into subViewData's
  // raw line array — that array also contains non-selectable '── combo ──'
  // header lines when there's more than one combo). Mirrors switchCursor's
  // role for the 'switch' subview above. modelListSelectable is populated
  // by buildOmniModelListOverlay() at the same time subViewData is set (see
  // its call sites below) and reset to [] whenever the panel closes.
  let modelListCursor = 0;
  let modelListSelectable = [];
  const buildSwitchOverlay = () => {
    if (!voidPersistent || !Array.isArray(voidPersistent.pool)) return ['전환 가능한 계정이 없습니다'];
    if (voidPersistent.pool.length === 0) return ['pool 이 비어 있습니다'];
    return voidPersistent.pool.map((m, i) => {
      const active = i === voidPersistent.activePoolIndex ? ' (활성)' : '';
      return `${m.name}  [${m.toolCommand || 'claude'}]${active}`;
    });
  };
  // Phase 2 (auto-mode): the 'X' key toggle lives further down alongside the
  // 'S' key handler; opts.voidPersistent.pollPendingRestart is polled from
  // barTimer below — see both call sites for the full seam.
  const pollPendingRestart = voidPersistent && typeof voidPersistent.pollPendingRestart === 'function'
    ? voidPersistent.pollPendingRestart : null;

  // ── void-to-void 메시징 (M key, Phase A) ─────────────────
  // FIRST-CLASS, not an experiment — active for every wrapped session, as
  // long as lib/messaging loads. If it fails to require for any reason
  // (missing files, unwritable storage dir, etc.), `messaging` stays null:
  // the M hint is omitted from the panel label and the M key is simply
  // unbound, exactly like any other unmatched key already falls through.
  // Nothing else about the control panel changes in that case.
  let messaging = null;
  try {
    messaging = {
      registry: require('./messaging/registry'),
      mailbox: require('./messaging/mailbox'),
      resumeFork: require('./messaging/resumeFork'),
    };
  } catch { messaging = null; }
  const selfMailId = () => (messaging ? messaging.registry.selfId() : null);

  let mailCursor = 0;          // cursor within the 'mail' top menu (0|1)
  let mailListCursor = 0;      // cursor within 'mail-inbox' / 'mail-send' / 'mail-send-seedtype' / 'mail-send-session' / 'mail-accept-session' lists
  let mailChecked = new Set(); // checked message files, 'mail-inbox' only
  let mailInboxEntries = null; // parallel array backing the active 'mail-inbox' rows
  let mailPeers = null;        // parallel array backing the active 'mail-send' rows
  let mailSendTarget = null;   // chosen recipient id, or '*' for broadcast
  let mailComposeBuf = '';     // inline compose buffer, 'mail-send-compose' only
  let mailFlash = null;        // one-shot confirmation line, consumed by buildMailMenuOverlay()
  let mailDetailFile = null;   // message file currently shown by 'mail-detail'
  // ── SEND flow additions (Phase B): seedType/task tag/own-session picker ──
  // Extends the original peer-only send flow with three more steps between
  // 'mail-send' (peer pick, unchanged) and 'mail-send-compose' (body, reused):
  //   mail-send → mail-send-seedtype → mail-send-task → [mail-send-session] → mail-send-compose
  // mail-send-session only appears for seedType resume/resume-fork.
  let mailSeedType = 'msg';      // 'msg' | 'resume' | 'resume-fork' — chosen in 'mail-send-seedtype'
  let mailTaskId = 'general';    // task tag — chosen/typed in 'mail-send-task'
  let mailTaskBuf = 'general';   // live edit buffer backing 'mail-send-task'
  let mailTaskOptions = null;    // parallel array of known task ids, for ↑/↓ cycling in 'mail-send-task'
  let mailSessions = null;       // parallel array backing 'mail-send-session' (sender's own claude sessions)
  let mailResumePointer = null;  // resumeFork.buildResumePointer() result, for resume/resume-fork sends
  // [a] accept (Phase B): confirm state for dispatching a message via
  // resumeFork.acceptSeed(). mailAcceptEntry is the full inbox record
  // (seedType/payload/body/task_id/file=handle). mailAcceptReturnView
  // remembers which mail subview to fall back to on Esc ('mail-inbox' or
  // 'mail-detail'). mailAcceptPromptText/mailAcceptDescription hold the
  // human-readable preview shown in the confirm popup — for seedType 'msg'
  // it doubles as the literal text injected into the child on Enter.
  // mailAcceptLandingSession is the receiver's OWN session (with its own
  // credentials) chosen in 'mail-accept-session', required before a
  // seedType 'resume' accept can be dispatched.
  let mailAcceptEntry = null;
  let mailAcceptPromptText = null;
  let mailAcceptReturnView = null;
  let mailAcceptLandingSession = null;
  let mailAcceptSessions = null; // parallel array backing 'mail-accept-session'

  const buildMailMenuOverlay = () => {
    if (!messaging) return ['메시징을 사용할 수 없습니다'];
    let unread = 0, total = 0;
    try {
      unread = messaging.mailbox.unreadCount(selfMailId());
      total  = messaging.mailbox.totalCount(selfMailId());
    } catch {}
    const rows = [];
    if (mailFlash) { rows.push(mailFlash); rows.push(''); mailFlash = null; }
    rows.push(`[1] 수신함 (${unread}/${total})`);
    rows.push('[2] 발송');
    try { // void link: 보낸 원격 메시지 중 아직 전달 확인이 없거나 실패한 것(정직한 상태 표시)
      const ob = require('./link/state').outboxSummary();
      if (ob.queued || ob.failed) rows.push(`원격 발송: 전달 대기 ${ob.queued} · 실패 ${ob.failed}  (void link status)`);
    } catch {}
    return rows;
  };

  // ── void-omni-persistent model list (Phase 2, Alt+M, selectable) ────────
  // `models` is the opts.omniPersistentModels object built by runner.js's
  // wrapOpts (see omniProfile.js's runOmniPersistentSession for the shape it
  // started from): { toolCommand, combos: [{name, models: string[]}], assigned }.
  // Shows every model in every combo (the same source data the
  // profile-creation flow in launcher.js picks from) — not just the slots
  // this profile happens to have assigned — tagging whichever entries are
  // currently assigned to a tier (claude) or the single active model (codex).
  //
  // Returns { lines, selectable } instead of a bare string[] (Phase 1's
  // shape): `lines` is still the flat display array composite() renders
  // as-is (unchanged rendering path — see composite()'s plain subViewData
  // line-loop), but selection/Enter now needs the RAW model id behind each
  // row (not the tag-decorated display string) and needs to skip the
  // '── comboName ──' header rows when navigating. `selectable` is built
  // alongside `lines` in the same loop (not parsed back out of the
  // formatted strings) as { lineIndex, modelId } entries, one per real
  // model row.
  const buildOmniModelListOverlay = (models) => {
    if (!models || !Array.isArray(models.combos) || models.combos.length === 0) {
      return { lines: ['모델 정보 없음'], selectable: [] };
    }
    const assigned = models.assigned || {};
    const tagFor = (modelId) => {
      if (models.toolCommand === 'claude') {
        const tags = [];
        if (modelId === assigned.opusModel) tags.push('Opus');
        if (modelId === assigned.sonnetModel) tags.push('Sonnet');
        if (modelId === assigned.haikuModel) tags.push('Haiku');
        if (modelId === assigned.fableModel) tags.push('Fable');
        return tags.length ? ` ${SIG_FG}[${tags.join('/')}]${RST}` : '';
      }
      if (models.toolCommand === 'codex') {
        return modelId === assigned.model ? ` ${SIG_FG}[현재]${RST}` : '';
      }
      return '';
    };
    const lines = [];
    const selectable = [];
    const multiCombo = models.combos.length > 1;
    for (const combo of models.combos) {
      if (multiCombo) lines.push(`${SIG_FG}── ${combo.name} ──${RST}`);
      for (const modelId of combo.models) {
        selectable.push({ lineIndex: lines.length, modelId });
        lines.push(`${modelId}${tagFor(modelId)}`);
      }
    }
    if (!lines.length) return { lines: ['모델 정보 없음'], selectable: [] };
    return { lines, selectable };
  };

  // void link: 다른 호스트에서 온 텍스트는 신뢰할 수 없다 — 저장 시 이미 sanitize 되지만(런타임),
  // 화면에 그리는 마지막 지점에서도 제어/이스케이프 시퀀스를 한 번 더 제거한다(이중 방어).
  const remoteText = (t) => { try { return require('./link/protocol').sanitizeText(t) || '(내용 없음)'; } catch { return String(t || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ''); } };
  const safeRemote = (t, n) => remoteText(t).replace(/[\n\t]+/g, ' ').slice(0, n);
  const formatMailRow = entry => {
    const box = mailChecked.has(entry.file) ? '[x]' : '[ ]';
    const dot = entry.read ? '●' : '○';
    const ts  = entry.timestamp ? String(entry.timestamp).replace('T', ' ').slice(0, 16) : '';
    // seedType/task_id 태그 — 평문 메시지(msg)+기본 태그(general)일 땐 표시하지
    // 않아 phase A 시절 행 포맷을 그대로 유지한다(additive).
    const seedTag = entry.seedType && entry.seedType !== 'msg' ? ` <${entry.seedType}>` : '';
    const taskTag = entry.task_id && entry.task_id !== 'general' ? ` #${entry.task_id}` : '';
    const remoteTag = entry.origin ? `[원격:${safeRemote(entry.origin.host, 16)}] ` : '';
    return `${box} ${dot} ${remoteTag}${entry.origin ? remoteText(entry.preview) : entry.preview || '(내용 없음)'}${seedTag}${taskTag}  ${ts}`;
  };

  const buildMailInboxOverlay = () => {
    mailInboxEntries = null;
    if (!messaging) return ['메시징을 사용할 수 없습니다'];
    let entries = [];
    try { entries = messaging.mailbox.listInbox(selfMailId()); } catch {}
    mailInboxEntries = entries;
    if (entries.length === 0) return ['받은 메시지가 없습니다'];
    return entries.map(formatMailRow);
  };

  // Naive char-count wrap (good enough for phase A: message bodies are plain
  // markdown text, no embedded SGR runs to account for like the gauge/usage
  // rows do).
  const wrapBodyText = (text, width) => {
    const w = Math.max(1, width);
    const out = [];
    for (const rawLine of String(text || '').split('\n')) {
      if (rawLine.length === 0) { out.push(''); continue; }
      let line = rawLine;
      while (textWidth(line) > w) {
        let cut = w;
        while (cut > 0 && textWidth(line.slice(0, cut)) > w) cut--;
        if (cut <= 0) cut = 1;
        out.push(line.slice(0, cut));
        line = line.slice(cut);
      }
      out.push(line);
    }
    return out;
  };

  const buildMailDetailOverlay = file => {
    if (!messaging) return ['메시징을 사용할 수 없습니다'];
    const entries = mailInboxEntries || [];
    const entry = entries.find(e => e.file === file);
    if (!entry) return ['메시지를 찾을 수 없습니다'];
    const { leftM, rightM } = computeMargins(cols, rows, hpad, vpad);
    const width = rightM - leftM + 1;
    const boxW = Math.min(width - 4, 70);
    const innerW = Math.max(10, boxW - 2 - 2);
    const header = entry.origin ? [
      `From: [원격: ${safeRemote(entry.origin.host, 24)}] ${safeRemote(entry.fromLabel || entry.from, 40)}`,
      `⚠ 다른 기기에서 온 신뢰할 수 없는 텍스트입니다 — 수락(a)하기 전에는 아무 에이전트에도 전달되지 않습니다`,
      `Time: ${entry.timestamp || ''}`,
      '',
    ] : [
      `From: ${entry.fromLabel || entry.from || '(알 수 없음)'} (${entry.from || '?'})`,
      `Time: ${entry.timestamp || ''}`,
      '',
    ];
    return header.concat(wrapBodyText(entry.origin ? remoteText(entry.body) : entry.body, innerW));
  };

  const buildMailSendPickOverlay = () => {
    mailPeers = null;
    if (!messaging) return ['메시징을 사용할 수 없습니다'];
    let peers = [];
    try { peers = messaging.registry.listPeers({ includeSelf: false }); } catch {}
    // void link: 원격 호스트의 인스턴스도 개별 대상으로만 나열한다(전체 broadcast 는 로컬 전용).
    let remotes = [];
    try { remotes = require('./link/state').remoteInstances(); } catch {}
    const remoteTargets = remotes.map(r => ({ remote: true, id: `${r.alias}/${r.instance.id}`, alias: r.alias, online: r.online, instance: r.instance }));
    mailPeers = peers.concat(remoteTargets);
    const rows = peers.map(p => `${p.label} #${p.pid}`);
    for (const t of remoteTargets) {
      const meta = [t.instance.tool, t.instance.session, t.instance.cwd].filter(Boolean).join(' · ');
      rows.push(`[원격 ${safeRemote(t.alias, 16)}] ${safeRemote(t.instance.id, 40)}${meta ? '  ' + safeRemote(meta, 40) : ''}${t.online ? '' : '  (오프라인 — 큐에 저장)'}`);
    }
    rows.push('[전체 broadcast — 이 기기 로컬만]');
    return rows;
  };

  // ── SEND step (b): seedType picker ──────────────────────
  // Order/value pairs are load-bearing — mailListCursor indexes directly into
  // this array both for rendering and for the Enter handler below.
  const SEED_TYPE_CHOICES = [
    { value: 'msg', label: '일반 메시지 (msg)' },
    { value: 'resume', label: '세션 이어서 진행 요청 (resume) — 내 세션을 상대에게 이관' },
    { value: 'resume-fork', label: '세션 포크 공유 (resume-fork) — 내 세션을 복사해서 공유' },
  ];
  const buildMailSeedTypeOverlay = () => SEED_TYPE_CHOICES.map(c => c.label);

  // ── SEND step (c): task 태그 선택/입력 ───────────────────
  // Hybrid list+textbox: ↑/↓ cycles mailTaskBuf through known tags (own inbox
  // task_id's ∪ 'general'), while typing edits mailTaskBuf directly. Enter
  // confirms whatever mailTaskBuf currently holds (cycled or typed) as the tag.
  const buildMailTaskOverlay = () => {
    mailTaskOptions = null;
    let options = ['general'];
    if (messaging) {
      try { options = messaging.mailbox.listTaskIds(selfMailId()); } catch {}
    }
    mailTaskOptions = options;
    return [
      '태그 선택 (↑/↓: 기존 태그 순환, 직접 입력도 가능)',
      '',
      `> ${mailTaskBuf}▍`,
      '',
      'Enter: 확인  ·  Esc: 뒤로',
    ];
  };

  // ── SEND step (d): 공유할 내 세션 선택 (resume/resume-fork 전용) ─────────
  // switchProfile.js의 eligibleSessions()와 동일한 필터(claude 세션만)를
  // 미러링한다 — messaging과 void-persistent는 서로 다른 관심사라 결합하지 않는다
  // (resumeFork.js 헤더 주석과 동일한 근거).
  const buildMailSessionPickOverlay = () => {
    mailSessions = null;
    let sessions = [];
    try { sessions = storage.getSessions().filter(s => (s.toolCommand || 'claude').toLowerCase() === 'claude'); } catch {}
    mailSessions = sessions;
    if (sessions.length === 0) return ['공유할 세션이 없습니다 (등록된 claude 네임드 세션 없음)'];
    return sessions.map(s => `${s.name}  [${s.toolCommand || 'claude'}]`);
  };

  const buildMailComposeOverlay = () => {
    const isRemoteTarget = String(mailSendTarget || '').startsWith('remote:');
    const peerMatch = (mailPeers || []).find(p => p.id === mailSendTarget);
    const targetLabel = mailSendTarget === '*'
      ? '전체 broadcast (로컬만)'
      : isRemoteTarget ? `원격 ${safeRemote(mailSendTarget.slice(7), 60)}`
      : (peerMatch ? peerMatch.label : (mailSendTarget || '?'));
    const seedLabel = (SEED_TYPE_CHOICES.find(c => c.value === mailSeedType) || {}).label || mailSeedType;
    return [
      `받는 사람: ${targetLabel}  ·  종류: ${seedLabel}  ·  태그: ${mailTaskId}`,
      '',
      `> ${mailComposeBuf}▍`,
      '',
      'Enter: 전송  ·  Esc: 취소',
    ];
  };

  // ── ACCEPT (Phase B): 세션 선택 (resume 전용) ────────────
  // 'resume' 을 수락하려면 landing configDir 이 필요하다 — 크리덴셜을 가진
  // 수신자 자신의 claude 세션이어야 한다(발신측 pointer 는 크리덴셜을 담지
  // 않는다). buildMailSessionPickOverlay 와 동일한 필터를 쓰지만 상태 변수는
  // 별개(mailAcceptSessions)다 — SEND 흐름과 ACCEPT 흐름이 같은 패널 안에서
  // 동시에 열릴 일은 없지만, 개념적으로 분리해 둔다.
  const buildMailAcceptSessionOverlay = () => {
    mailAcceptSessions = null;
    let sessions = [];
    try { sessions = storage.getSessions().filter(s => (s.toolCommand || 'claude').toLowerCase() === 'claude'); } catch {}
    mailAcceptSessions = sessions;
    if (sessions.length === 0) return ['이관받을 세션이 없습니다 (등록된 claude 네임드 세션 없음)'];
    return sessions.map(s => `${s.name}  [${s.toolCommand || 'claude'}]`);
  };

  // [a] accept (Phase B) — double-confirm popup shown before dispatching a
  // message via resumeFork.acceptSeed(). description is a human-readable
  // preview of what Enter will do; for seedType 'msg' it doubles as the exact
  // text written verbatim (no trailing newline) via child.write() on Enter —
  // for 'resume'/'resume-fork' the actual acceptSeed() side effects (jsonl
  // copy, new session registration, source lock) only happen on Enter, never
  // while building this preview.
  const buildMailAcceptConfirmOverlay = description => [
    description,
    '',
    '[enter: 승락]  [esc: 취소]',
  ];

  // Pure preview-text builder — never calls resumeFork.acceptSeed() (which has
  // real side effects for resume/resume-fork: jsonl copy, session
  // registration, source lock). Safe exception: seedType 'msg' IS pure
  // (buildMsgAcceptPrompt just formats text), so calling acceptSeed() here for
  // msg is fine and lets the confirm popup show the exact text that will be
  // injected, matching the pre-existing UX.
  const describeAcceptPreview = entry => {
    if (!entry) return '';
    if (entry.seedType === 'msg') {
      try { return messaging.resumeFork.acceptSeed(entry, {}).promptText; }
      catch { return entry.body || ''; }
    }
    if (entry.seedType === 'resume-fork') {
      const p = entry.payload || {};
      return `'${entry.fromLabel || entry.from || '?'}' 님의 세션 '${p.sourceProfile || '?'}' 을(를) 포크하여 새 세션으로 등록합니다.`;
    }
    if (entry.seedType === 'resume') {
      const p = entry.payload || {};
      const landing = mailAcceptLandingSession;
      return `'${p.sourceProfile || '?'}' 세션을 '${landing ? landing.name : '(세션 미선택)'}' 프로필로 이관합니다. (원본 세션은 잠금 처리됩니다)`;
    }
    return entry.body || '';
  };

  // [a] accept 진입점 — mail-inbox/mail-detail 두 호출부가 공유한다.
  // seedType 'resume' 는 landing configDir(수신자 자신의 크리덴셜을 가진
  // claude 세션)이 반드시 필요하므로 'mail-accept-session' 피커를 먼저 거친다.
  // 'msg'/'resume-fork' 는 곧바로 이중 확인 팝업으로 간다 — 실제 acceptSeed()
  // 호출(부작용 발생)은 그 팝업의 Enter 입력에서만 일어난다.
  const beginAcceptFlow = (entry, returnView) => {
    mailAcceptEntry = entry;
    mailAcceptReturnView = returnView;
    mailAcceptLandingSession = null;
    if (entry.seedType === 'resume') {
      mailListCursor = 0;
      panelSubView = 'mail-accept-session';
      subViewData = buildMailAcceptSessionOverlay();
      return;
    }
    mailAcceptPromptText = describeAcceptPreview(entry);
    panelSubView = 'mail-accept-confirm';
    subViewData = buildMailAcceptConfirmOverlay(mailAcceptPromptText);
  };

  // ── Top-bar usage gauge (throttled, cache-only) ─────────
  // Shows the CURRENTLY RUNNING session's cached session/weekly usage as a
  // compact block-bar in topBar's otherwise-unused right slot. Recomputed at
  // most once per GAUGE_REFRESH_MS because composite() repaints many times per
  // second and opts.buildUsageOverview() reads a file + one DB row PER session.
  let gaugeText = '';
  let gaugeComputedAt = 0;
  // 1000ms: aligned with barTimer's 1-second idle repaint tick below, so the
  // gauge refreshes its cache read in sync with the footer clock. Still a
  // read-only cache lookup (no fetch), and sub-second repaint bursts from
  // child output still coalesce into at most one recompute per second.
  const GAUGE_REFRESH_MS = 1000;

  const buildGaugeText = () => {
    if (typeof opts.buildUsageOverview !== 'function') return '';
    let entries = null;
    try { entries = opts.buildUsageOverview(); } catch { return ''; }
    if (!Array.isArray(entries) || entries.length === 0) return '';
    const cmd = (tool.command || '').toLowerCase();
    const provider = cmd === 'codex' ? 'codex' : cmd === 'agy' ? 'agy' : 'claude';
    const sessionKey = gaugeKey();
    const entry = entries.find(e => e && e.toolCommand === provider && e.sessionKey === sessionKey);
    const cached = entry && entry.cached;
    // 전환 선택기에서 고른 대상의 사용량을 모르면 "확인 불가"(현재 프로필은 기존처럼 비움).
    if (!cached || (!cached.session && !cached.weekly)) return sessionKey === loginKey() ? '' : 'S/W 확인 불가';

    // Budget: mirror topBar's tabsWidth math against the CURRENT cols/label.
    const plainLeft = ` Wrapper >_  ${label} `;
    const budget = Math.max(0, cols - textWidth(plainLeft) - 1);
    if (budget <= 0) return '';
    return composeGaugeText(cached, budget);
  };

  // 상단 바 사용량은 기본이 지금 쓰는 로그인(soft override 중이면 그 로그인), 전환 선택기(S)가 열려 있는 동안만 선택된 대상의 것(닫히면 자동으로 원래대로).
  function loginKey() { return (sessionSwitch && sessionSwitch.login) || opts.sessionKey || 'default'; }
  function gaugeKey() {
    if (/^sswitch/.test(panelSubView || '') && swTargets[swIdx] && swTargets[swIdx].name !== loginKey()) return swTargets[swIdx].name;
    return loginKey();
  }
  let gaugeKeyShown = null;
  const currentGaugeText = () => {
    const now = Date.now();
    const key = gaugeKey();
    if (now - gaugeComputedAt >= GAUGE_REFRESH_MS || key !== gaugeKeyShown) {
      gaugeText = buildGaugeText();
      gaugeComputedAt = now;
      gaugeKeyShown = key;
    }
    return gaugeText;
  };

  const currentDims = () => ptyDims(cols, rows, hpad, vpad);
  const dims0 = currentDims();
  const term = new Terminal({
    cols: dims0.ptycols,
    rows: dims0.ptyrows,
    allowProposedApi: true,
    scrollback: 1000,
  });

  // node-pty's Windows backend does not resolve the `cmd` PATH alias. Use
  // ComSpec (normally C:\\Windows\\System32\\cmd.exe) so ConPTY can create
  // the child instead of failing with "File not found" and triggering fallback.
  const ptyCmd = process.platform === 'win32'
    ? (process.env.ComSpec || process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe')
    : tool.command;
  const ptyArgs = process.platform === 'win32'
    ? ['/c', tool.command, ...(tool.args || [])]
    : (tool.args || []);

  require('./bootScreen').step('도구 프로세스 실행 (pty.spawn)');
  let child;
  try {
    child = pty.spawn(ptyCmd, ptyArgs, {
      name: 'xterm-256color',
      cols: dims0.ptycols,
      rows: dims0.ptyrows,
      cwd: process.cwd(),
      env: { ...env, TERM: 'xterm-256color' },
    });
  } catch (e) {
    if (entryDebugLog) entryDebugLog(`EXIT: pty.spawn failed: ${e.message}`);
    return false;
  }
  if (opts.onChildPid) { try { opts.onChildPid(child.pid); } catch {} }
  if (entryDebugLog) entryDebugLog('pty.spawn OK, entering onStdin wiring');

  process.stdout.write('\x1b[?1049h'); // alternate screen (isolate scrollback)
  process.stdout.write('\x1b[2J\x1b[H'); // one initial clear
  // claude/default don't force their own mouse tracking on (see inputProfile
  // above) — they merely relay whatever claude itself toggles. Whenever
  // claude's tracking is OFF, some terminals (xterm's alternateScroll
  // resource; several Linux/Windows emulators default it on) convert a wheel
  // turn on the alt screen into synthesized Up/Down arrow-key bytes that are
  // byte-identical to a real arrow keypress by the time they reach this
  // process — nothing here can tell them apart. Disabling mode 1007 stops
  // that synthesis at the source instead of forwarding wrong keystrokes to
  // the child; restored on teardown below.
  if (!inputProfile.wrapperMouse) process.stdout.write('\x1b[?1007l');

  // launcher/runner 가 메뉴→래퍼 전환 동안 띄운 boot 화면 종료 + 그 사이 눌린 키 폐기(도구/메뉴로 새지 않게).
  // keepRaw:false → 아래 prevRaw 가 원래(cooked) 값으로 잡혀 종료 시 raw 가 정상 복원된다.
  try { require('./bootScreen').end({ keepRaw: false }); } catch {}
  require('./launchTrace').step('도구 첫 출력 대기'); // 이후 onData 첫 호출에서 finish
  const prevRaw = process.stdin.isRaw;
  if (canSetRawMode) process.stdin.setRawMode(true);
  // AFTER raw mode: Windows ConPTY forwards mouse DECSETs to the real terminal only while this console is in VT-input (raw)
  // mode, otherwise it drops them and the terminal turns wheel turns into Up/Down keys. Teardown disables before leaving raw.
  if (inputProfile.wrapperMouse) process.stdout.write(inputProfile.mouseEnable);
  process.stdin.resume();

  // ── Debounced / coalesced repaint ───────────────────────
  // A burst of child output within one tick collapses into a single repaint.
  let repaintPending = false;
  let done = false;

  // ── Wrapper-owned selection (codex/agy: the child has no mouse support of its
  // own) ─ anchors are headless-buffer markers, so a selection stays attached to
  // its text while output scrolls and is dropped if that text is trimmed away.
  let sel = null;            // { a:{m,col}, b:{m,col}, moved, done, type }
  let flashText = '';
  let flashTimer = null;
  const mouseGeom = () => {
    const { topM, leftM } = computeMargins(cols, rows, hpad, vpad);
    const d = currentDims();
    return { topM, leftM, cols: d.ptycols, rows: d.ptyrows };
  };
  const markAt = (row, col) => {
    const b = term.buffer.active;
    const abs = b.viewportY + row;
    // The alt screen has no scrollback and xterm refuses markers there; a fixed
    // line is then exact (nothing can scroll into history).
    const m = term.registerMarker(abs - (b.baseY + b.cursorY)) || { line: abs, isDisposed: false, dispose() {} };
    return { m, col };
  };
  const dropSel = () => {
    if (!sel) return;
    sel.a.m.dispose(); sel.b.m.dispose();
    sel = null;
    scheduleRepaint();
  };
  const liveSelection = () => {
    if (sel && (sel.a.m.isDisposed || sel.b.m.isDisposed || term.buffer.active.type !== sel.type)) dropSel();
    return sel ? { a: { line: sel.a.m.line, col: sel.a.col }, b: { line: sel.b.m.line, col: sel.b.col } } : null;
  };
  const flash = (text, ms = 2500) => {
    flashText = text;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flashText = ''; flashTimer = null; scheduleRepaint(); }, ms);
    scheduleRepaint();
  };
  const onWrapperMouse = ev => {
    const g = mouseGeom();
    const cx = ev.x - g.leftM, cy = ev.y - g.topM;
    const inside = cx >= 0 && cx < g.cols && cy >= 0 && cy < g.rows;
    const col = Math.min(g.cols - 1, Math.max(0, cx)), row = Math.min(g.rows - 1, Math.max(0, cy));
    if (ev.final === 'M' && !(ev.b & 32)) { // press: a plain click selects/copies nothing
      dropSel();
      if ((ev.b & 3) === 0 && inside && !panelOpen) {
        const a = markAt(row, col), b = markAt(row, col);
        if (a && b) sel = { a, b, moved: false, done: false, type: term.buffer.active.type };
      }
      return;
    }
    if (!sel || sel.done) return;
    const head = markAt(row, col);
    if (!head) return;
    sel.b.m.dispose();
    sel.b = head;
    if (head.m.line !== sel.a.m.line || head.col !== sel.a.col) sel.moved = true;
    if (ev.final === 'M') { scheduleRepaint(); return; }
    // release: copy exactly the text the highlight covers right now
    const range = sel.moved && liveSelection();
    const text = range ? mouseCopy.selectionText(term.buffer.active, range.a, range.b, g.cols) : '';
    if (!text) { dropSel(); return; }
    sel.done = true;
    // Terminal-only: an OS-clipboard fallback would fill the SERVER's clipboard (SSH/Orca).
    // OSC 52 is fire-and-forget, so this says "sent", never "arrived".
    const r = require('./clipboard').copyToClipboard(text, { terminalOnly: true });
    flash(r.ok ? ` 복사 요청 전송 (${[...text].length}자, OSC 52) ` : ' 복사 실패 ');
    scheduleRepaint();
  };

  function paint() {
    if (done) return;
    // Mail subviews share one highlighted-row concept across two different
    // local cursor variables ('mail' uses mailCursor, every other list-based
    // mail subview uses mailListCursor) — composite() just needs whichever
    // one is live. Text-input subviews ('mail-send-task', 'mail-send-compose')
    // have no cursor row of their own, so they fall through to null.
    const MAIL_LIST_SUBVIEWS = ['mail-inbox', 'mail-send', 'mail-send-seedtype', 'mail-send-session', 'mail-accept-session'];
    const mailCursorForPaint = panelSubView === 'mail' ? mailCursor
      : MAIL_LIST_SUBVIEWS.includes(panelSubView) ? mailListCursor
      : null;
    // Translate the selectable-entry cursor (index into modelListSelectable)
    // into the actual rendered line index composite() needs to highlight —
    // composite() has no access to modelListSelectable itself (a closure
    // variable here), only the resolved line index.
    const modelListCursorForPaint = panelSubView === 'omni-model-list' && modelListSelectable[modelListCursor]
      ? modelListSelectable[modelListCursor].lineIndex
      : null;
    process.stdout.write(composite(term, cols, rows, hpad, vpad, label, flashText || rebootStatus || helpText, panelOpen, panelSubView, subViewData, currentGaugeText(), voidPersistent, switchCursor, Boolean(messaging), mailCursorForPaint, Boolean(omniPersistentModels), modelListCursorForPaint, liveSelection(), Boolean(sessionSwitch), panelSubView === 'sswitch' ? switchBarText() : null, Boolean(reboot)));
  }
  function scheduleRepaint() {
    if (repaintPending || done) return;
    repaintPending = true;
    setImmediate(() => { repaintPending = false; paint(); });
  }

  // ── I/O wiring ──────────────────────────────────────────
  let closeRequested = false;
  const closeWrapper = () => {
    if (closeRequested) return;
    closeRequested = true;
    if (opts.onChildClosing) { try { opts.onChildClosing(); } catch {} } // 내리기 전(claude 가 sessions/<pid>.json 을 지우기 전)에 읽게
    // A node-pty child owns a Windows ConPTY process tree. Killing its cmd.exe
    // host closes the launched CLI too, then normal teardown returns to VOID.
    try { child.kill(); } catch {}
  };
  const togglePanel = () => {
    panelOpen = !panelOpen;
    if (!panelOpen) {
      panelSubView = null; subViewData = null; usageEntries = null;
      // Reset transient mail UI state so reopening the panel starts clean
      // rather than resuming mid-compose or with a stale checked-set.
      mailCursor = 0; mailListCursor = 0; mailChecked = new Set();
      mailInboxEntries = null; mailPeers = null; mailSendTarget = null;
      mailComposeBuf = ''; mailFlash = null;
      mailSeedType = 'msg'; mailTaskId = 'general'; mailTaskBuf = 'general';
      mailTaskOptions = null; mailSessions = null; mailResumePointer = null;
      mailAcceptEntry = null; mailAcceptPromptText = null; mailAcceptReturnView = null;
      mailAcceptLandingSession = null; mailAcceptSessions = null;
      modelListCursor = 0; modelListSelectable = [];
    }
    const d = currentDims();
    term.resize(d.ptycols, d.ptyrows);
    child.resize(d.ptycols, d.ptyrows);
    scheduleRepaint();
  };

  // ── 세션 전환 (S 키 / 자동) ─────────────────────────────
  // 전환 자체는 이 파일 아래쪽 루프 래퍼(runXtermWrapped)가 한다: 여기서는 요청만 남기고 child 를 내린다.
  let lastOutputAt = Date.now();
  let switchInFlight = false;
  const screenText = () => {
    const b = term.buffer.active; let t = '';
    for (let i = 0; i < term.rows; i++) { const l = b.getLine(b.baseY + i); if (l) t += l.translateToString(true) + '\n'; }
    return t;
  };
  const childBusy = () => require('./sessionSwitch').looksBusy(screenText(), Date.now() - lastOutputAt);
  const requestSwitch = (name, auto) => {
    if (switchInFlight || !mailRestartSignal) return;
    switchInFlight = true;
    mailRestartSignal.requested = { switchTo: name, auto: !!auto };
    // 응답 중이면 ESC 로 먼저 중단시키고(진행 중이던 줄이 기록에 남도록) 잠시 뒤 내린다.
    if (childBusy()) { try { child.write('\x1b'); } catch {} setTimeout(closeWrapper, 800); } else closeWrapper();
  };
  // S → 한 줄 선택기: "1: soft  2: hard  ◀ CLAUDE CODE [프로필] ▶". ←/→ 로 대상(현재 프로필은 맨 끝, 흐림·hard 불가), 1/2 로 전환.
  // soft = 프로세스·프로필(설정·hooks·대화)은 그대로, 이 세션의 로그인만 대상 프로필의 로그인으로(로그인 뷰 교체, 저장 안 함). 한 번 확인한다.
  // hard = 프로세스 교체(자동 전환도 hard).
  let swTargets = [], swIdx = 0, swPending = null;
  const openSessionSwitch = () => { swTargets = sessionSwitch.targets(); swIdx = 0; swPending = null; panelSubView = 'sswitch'; subViewData = null; scheduleRepaint(); };
  function switchBarText() {
    const dim = t => `\x1b[2m${t}\x1b[22m`;
    const head = ' Control Panel  ·  ';
    if (!swTargets.some(t => !t.current)) return head + '전환할 프로필 없음  ·  Esc: 패널로 복귀 ';
    const t = swTargets[swIdx];
    const tag = t.current ? (t.softOk ? ' (현재 · 기본 로그인으로)' : ' (현재)') : t.name === sessionSwitch.login ? ' (현재 로그인)' : '';
    const why = !t.ok && !t.softOk && !t.current ? ` ✗ ${t.reason}` : '';
    const name = t.ok || t.softOk ? t.name + tag : dim(t.name + tag + why);
    const k1 = t.softOk ? '1: soft' : dim('1: soft'), k2 = t.ok ? '2: hard' : dim('2: hard');
    return `${head}${k1}  ${k2}  ${SIG_BG}${BLACK} ◀ CLAUDE CODE [${name}] ▶ ${RST}${BOLD}  ·  ←/→: 대상  ·  Esc: 패널로 복귀 `;
  }
  // 2(hard): 선택된 대상으로 바로 전환(확인 단계 없음). 응답 중일 때만 한 번 확인한다.
  const hardSwitchSelected = () => {
    const t = swTargets[swIdx];
    if (!t) return;
    if (t.current) { flash('현재 세션'); return; }
    if (!t.ok) { flash(`전환 불가: ${t.reason}`); return; }
    if (childBusy()) { swPending = t.name; panelSubView = 'sswitch-confirm'; subViewData = [`claude 가 응답 중입니다. [${t.name}] 으로 전환할까요?`, '진행 중인 응답은 끊깁니다.  Enter: 전환  ·  Esc: 취소']; scheduleRepaint(); return; }
    panelSubView = null; subViewData = null; requestSwitch(t.name, false);
  };
  // 1(soft): 같은 프로세스에서 로그인만 바꾼다 — 다른 로그인이면 이 대화의 이후 요청이 그 계정으로 간다는 것을 한 번 확인받는다(사람이 Enter).
  const softSwitchSelected = () => {
    const t = swTargets[swIdx];
    if (!t) return;
    if (!t.softOk) { flash(`soft 불가: ${t.softReason}`); return; }
    if (t.name === sessionSwitch.current) { doSoftSwitch(t.name); return; } // 기본 로그인으로 복귀는 확인 없이
    swPending = t.name; panelSubView = 'sswitch-soft';
    subViewData = [`프로필 ${sessionSwitch.current} 그대로, 로그인만 [${t.name}] 로 (프로세스 유지)`,
      `이후 요청(대화 기록 포함)은 [${t.name}] 계정으로 갑니다`,
      '저장 안 함 — 새로 실행하면 기본 로그인',
      'Enter: 전환  ·  Esc: 취소'];
    scheduleRepaint();
  };
  const doSoftSwitch = (name) => {
    let r = null; try { r = sessionSwitch.soft(name); } catch (e) { flash('soft 전환 실패: ' + e.message); return; }
    if (!r) { flash('soft 전환 실패'); return; }
    panelSubView = null; subViewData = null; swPending = null;
    label = r.label;
    gaugeComputedAt = 0; // 사용량 표시를 새 로그인 기준으로 바로 다시 계산
    if (panelOpen) togglePanel();
    flash(r.notice, 6000);
    scheduleRepaint();
  };
  // R → 재기동: void 프로세스 자체를 새 코드로 다시 띄운다(같은 프로필·같은 대화). 실제 종료/재실행은 아래 runXtermWrapped 루프.
  // Enter = 이 프로세스, a = 데몬이 모든 재기동 가능 claude void 에 신호. 응답 중이면 끝나길(idle) 기다렸다가 내려간다.
  let rebootWaiting = false, rebootReq = null;
  const armReboot = (how) => {
    rebootWaiting = true;
    rebootStatus = childBusy() ? `재기동 대기 중 — claude 응답이 끝나면 새 void 로 다시 시작합니다${how}` : `재기동 중…${how}`;
    scheduleRepaint();
  };
  const startReboot = (all) => {
    if (panelOpen) togglePanel();
    if (!all) { armReboot(''); return; }
    try {
      const base = require('./storage').storageDir();
      rebootReq = { base, id: require('./voidReboot').writeRequest(base), t0: Date.now() };
      rebootStatus = '모든 void 재기동 요청 중…'; scheduleRepaint();
    } catch (e) { flash('재기동 요청 실패: ' + e.message); }
  };
  const pollReboot = () => {
    if (rebootReq) {
      const VR = require('./voidReboot');
      const res = VR.readResult(rebootReq.base, rebootReq.id);
      if (res) { rebootReq = null; rebootStatus = ''; flash(VR.summarize(res), 8000); }
      else if (Date.now() - rebootReq.t0 > 6000) { rebootReq = null; rebootStatus = ''; flash('데몬이 응답하지 않습니다 — void daemon restart 후 다시 시도하세요', 8000); }
      scheduleRepaint();
    }
    if (rebootWaiting && !closeRequested && !switchInFlight) {
      rebootStatus = childBusy() ? '재기동 대기 중 — claude 응답이 끝나면 새 void 로 다시 시작합니다' : '재기동 중…';
      if (!childBusy()) {
        // child 가 내려간 뒤 spec 을 만든다(기록 flush 후 세션 id 해석) — runXtermWrapped 루프가 처리.
        switchInFlight = true; mailRestartSignal.requested = { reboot: true }; closeWrapper();
      }
    }
  };
  // 다른 곳(데몬의 a)이 SIGUSR2 를 보내면 이 프로세스도 같은 R 흐름(응답 끝나면 재기동)을 탄다.
  if (reboot && mailRestartSignal) {
    setRebootHandler(() => { if (!rebootWaiting && !closeRequested) armReboot('  (전체 재기동)'); });
    try { require('./messaging/registry').updateSelf({ reboot: true }); } catch {}
  }
  // 자동 전환 후 보낼 입력("계속 진행해"): 재시작한 claude 출력이 잠잠해지고 확인창이 없을 때 보낸다.
  let startInput = opts.__startInput || '';
  let startInputTimer = null;
  let consentTimer = null;
  if (startInput) {
    const t0 = Date.now();
    startInputTimer = setInterval(() => {
      const quiet = Date.now() - lastOutputAt > 1500 && Date.now() - t0 > 2500;
      // 확인창(폴더 신뢰, "다른 계정의 세션" 복사 동의 등)이 떠 있는 동안은 문장을 보내지 않고 사람이 답할 때까지 기다린다(10분 후 포기).
      if (Date.now() - t0 > 600000) { clearInterval(startInputTimer); startInputTimer = null; return; }
      if (!quiet || /trust this folder|Do you trust|Yes, I trust|belongs to another account|Copy this session/i.test(screenText())) return;
      clearInterval(startInputTimer); startInputTimer = null;
      try { child.write(startInput); setTimeout(() => { try { child.write('\r'); } catch {} }, 400); } catch {}
    }, 500);
  }
  // 자동 전환 직후 다른 계정 동의창에서 멈추면 알림을 한 번만 보낸다(같은 대기에 반복 발송 없음). 창이 안 뜨면 2분 뒤 포기.
  if (opts.__consentNotice && sessionSwitch) {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (/belongs to another account/i.test(screenText())) {
        clearInterval(iv); try { sessionSwitch.notifyConsent(opts.__consentNotice); } catch {}
      } else if (Date.now() - t0 > 120000) clearInterval(iv);
    }, 1000);
    consentTimer = iv;
  }
  if (opts.__startNotice) setTimeout(() => flash(opts.__startNotice, 8000), 300);

  // ── Control-panel sub-overlays (help / usage) ───────────
  // Accurate description of the keybindings actually implemented in this file.
  const buildHelpOverlay = () => [
    'Ctrl+\\        컨트롤 패널 열기/닫기',
    'PgUp/PgDn     스크롤백 스크롤 — 기본 화면 버퍼에서만 동작.',
    '              전체화면 TUI(alt-screen)에서는 앱이 직접 처리',
    'Shift+드래그  선택영역 복사 (터미널 기본 동작)',
    '',
    '── 패널이 열려 있을 때 ──',
    'H             도움말 (이 화면)',
    'U             사용량 조회',
    // M-key hint mirrors the panel bar (composite() line ~630): shown
    // whenever lib/messaging loaded, since the 'M' handler is gated on
    // `messaging` alone — unconditional, unaffected by void-omni-persistent.
    ...(messaging ? ['M             메시징 (받은 편지함 · 보내기)'] : []),
    // Alt+M (void-omni-persistent, Phase 2): a separate, additive line —
    // only shown when the caller opted in via opts.omniPersistentModels.
    ...(omniPersistentModels ? ['Alt+M         모델 목록 조회'] : []),
    ...(sessionSwitch ? ['S             세션 전환 (←/→ 프로필 · 1: soft 이 세션의 로그인만 교체 · 2: hard 프로세스 교체)'] : []),
    'Enter         세션 종료 후 void 홈으로 복귀',
    'Esc           패널 닫기',
    '',
    '── 도움말/사용량 화면에서 ──',
    'Esc / Enter   패널로 복귀 (세션은 유지됨)',
  ];

  const formatUsageRow = (toolCommand, sessionKey, data) => {
    // Row budget mirrors composite()'s overlay box math against the live
    // cols/rows: boxW = min(width - 4, 70), rows trimmed to innerW - 2.
    const { leftM, rightM } = computeMargins(cols, rows, hpad, vpad);
    const budget = Math.min((rightM - leftM + 1) - 4, 70) - 4;
    return composeUsageRow(toolCommand, sessionKey, data, Math.max(0, budget));
  };

  const buildUsageOverlaySync = () => {
    usageEntries = null;
    if (typeof opts.buildUsageOverview !== 'function') {
      return ['사용량 데이터를 사용할 수 없습니다'];
    }
    let entries = null;
    try { entries = opts.buildUsageOverview(); } catch {}
    if (!Array.isArray(entries) || entries.length === 0) {
      return ['사용량 데이터를 사용할 수 없습니다'];
    }
    usageEntries = entries;
    return entries.map(e => formatUsageRow(e.toolCommand, e.sessionKey, e.cached));
  };

  // Live refetch for the CURRENTLY RUNNING session only; the matching overlay
  // row is updated in place when it resolves (if the overlay is still open).
  let usageRefreshGen = 0;
  const startUsageRefresh = () => {
    if (typeof opts.refreshCurrentUsage !== 'function') return;
    if (!Array.isArray(usageEntries) || !Array.isArray(subViewData)) return;
    const myGen = ++usageRefreshGen;
    const cmd = (tool.command || '').toLowerCase();
    const provider = cmd === 'codex' ? 'codex' : cmd === 'agy' ? 'agy' : 'claude';
    const sessionKey = opts.sessionKey || 'default';
    const idx = usageEntries.findIndex(e => e.toolCommand === provider && e.sessionKey === sessionKey);
    if (idx < 0 || idx >= subViewData.length) return;
    subViewData[idx] += '  (갱신 중…)';
    let p;
    try {
      p = opts.refreshCurrentUsage({
        configDir: env.CLAUDE_CONFIG_DIR || env.CODEX_HOME || env.AGY_CONFIG_DIR,
        sessionKey,
      });
    } catch { return; }
    Promise.resolve(p).then(result => {
      // The user may have already closed the overlay (or the whole wrapper),
      // or reopened it — a newer refresh generation supersedes this one.
      if (done || myGen !== usageRefreshGen || panelSubView !== 'usage' || !Array.isArray(subViewData)) return;
      if (idx >= subViewData.length) return;
      subViewData[idx] = (result && (result.session || result.weekly))
        ? formatUsageRow(provider, sessionKey, result) + (result.stale ? ' (캐시)' : '')
        : `${provider}/${sessionKey}: 조회 실패`;
      scheduleRepaint();
    }).catch(() => {});
  };
  // PgUp/PgDn arrive as multi-byte escape sequences (\x1b[5~ / \x1b[6~). On
  // some platforms (observed on Linux/WSL pty relays) the bytes land split
  // across two separate 'data' events instead of one, so a naive per-chunk
  // .includes() check silently misses them. Buffer a lone partial prefix and
  // reassemble it with the next chunk; flush it as plain input after a short
  // timeout so a genuine standalone Escape keypress still passes through.
  let escBuf = '';
  let escTimer = null;
  const ESC_PREFIXES = ['\x1b', '\x1b[', '\x1b[5', '\x1b[6'];
  const flushEscBuf = () => {
    if (escTimer) { clearTimeout(escTimer); escTimer = null; }
    if (!escBuf) return;
    const pending = escBuf;
    escBuf = '';
    child.write(pending);
  };
  // Same split-chunk risk, but for child->terminal mouse DECSET detection in
  // onData below; unlike escBuf this has nothing to forward, so a stale
  // partial prefix is simply dropped once its timeout fires.
  const childModes = mouseCopy.newModeState();
  const childMouseSt = { down: 0, ignore: false };
  const osc52Tap = mouseCopy.createOsc52Tap();
  let mouseSeqBuf = '';
  let mouseSeqTimer = null;
  // Opt-in raw-byte logging (VOID_DEBUG_KEYS=1) to diagnose terminals that send
  // a different byte sequence than the xterm-standard \x1b[5~/\x1b[6~ for
  // PgUp/PgDn. Logs only chunks containing an ESC byte, never plain typed text.
  if (entryDebugLog) entryDebugLog(`--- onStdin wired (pid=${process.pid}) ---`);
  const onStdin = data => {
    let input = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    if (entryDebugLog && input.includes('\x1b')) {
      entryDebugLog(`raw hex=${Buffer.from(input, 'utf8').toString('hex')} bufferType=${term.buffer.active.type}`);
    }
    if (escBuf) {
      input = escBuf + input;
      escBuf = '';
      if (escTimer) { clearTimeout(escTimer); escTimer = null; }
    }
    // Mouse reports always reach us as SGR (the outer terminal is forced into 1006,
    // see onData). A burst of wheel reports from one notch collapses to one step per
    // direction per chunk (PgUp/PgDn for claude/default, 3 scrolled lines for the
    // wrapper-owned profiles). Everything else:
    //  - wrapperMouse (codex/agy): the child never asked for the mouse, so the wrapper
    //    owns drag-selection + OSC 52 copy (onWrapperMouse) and the child sees nothing.
    //  - claude/default: the child negotiated its own tracking; translate the report
    //    from outer to the child's own coordinates (the child screen sits below the
    //    title bar) and re-encode it the way the child asked.
    let sawUp = false, sawDown = false;
    const rewritten = mouseCopy.rewriteMouse(input, ev => {
      if (ev.b & 64) { if ((ev.b & 1) === 0) sawUp = true; else sawDown = true; return ''; }
      if (inputProfile.wrapperMouse) { try { onWrapperMouse(ev); } catch {} return ''; }
      const mapped = mouseCopy.mapToChild(ev, childMouseSt, mouseGeom());
      return mapped ? mouseCopy.encodeMouse(mapped, mouseCopy.encodingOf(childModes)) : '';
    });
    input = rewritten.out;
    if (rewritten.pending) { escBuf = rewritten.pending; escTimer = setTimeout(flushEscBuf, 25); }
    // Wrapper-owned claude (Windows) in its full-screen mode: the alt buffer has no scrollback, so page the app itself.
    const wheelToApp = !inputProfile.wrapperMouse || (isClaude && term.buffer.active.type === 'alternate');
    if (!wheelToApp) {
      const wheelDelta = (sawDown ? 3 : 0) - (sawUp ? 3 : 0);
      if (wheelDelta !== 0) {
        term.scrollLines(wheelDelta);
        scheduleRepaint();
      }
    } else {
      if (sawUp) input += '\x1b[5~';
      if (sawDown) input += '\x1b[6~';
    }
    if (!input) return;
    // The alternate screen buffer (entered by full-screen TUI children like
    // Claude Code / Codex) has no scrollback of its own — same as a real
    // terminal, PageUp/PageDown there belong to the app, not the terminal.
    // Only hijack them for our own scrollback while on the primary buffer;
    // otherwise let the child handle them (it may implement its own scroll).
    const onPrimaryBuffer = term.buffer.active.type === 'normal';
    if (onPrimaryBuffer && input.includes('\x1b[5~')) {
      term.scrollPages(-1);
      scheduleRepaint();
      return;
    }
    if (onPrimaryBuffer && input.includes('\x1b[6~')) {
      term.scrollPages(1);
      scheduleRepaint();
      return;
    }
    // Ctrl+\\ (0x1c) is the reliable control-panel shortcut on Windows.
    if (input.includes('\x1c')) {
      togglePanel();
      return;
    }
    if (panelOpen) {
      // Korean IME jamo -> QWERTY fallback (lib/hangulKeymap.js) for the bare-
      // letter command hotkeys below (vi-nav k/j, mail actions r/R/d/D/c/C/a/A,
      // base panel keys H/U/S/X/M). Never applied to the free-text compose
      // buffers (mail-send-task/mail-send-compose accumulate `input` verbatim,
      // see their per-char loops further down) or to the raw child passthrough
      // at the bottom of this handler.
      const hkInput = hangulToQwerty(input) || input;
      // 'switch' sub-overlay (void-persistent, phase 1): unlike help/usage it is
      // an actual list — Up/Down move the cursor, Enter invokes the switch
      // instead of just closing back to the panel base view. Checked before
      // the generic panelSubView branch below since its Esc/Enter semantics differ.
      if (panelSubView === 'reboot') {
        if (/^[\r\n]+$/.test(input)) { startReboot(false); return; }
        if (hkInput === 'a' || hkInput === 'A') { startReboot(true); return; }
        if (input.includes('\x1b')) { panelSubView = null; subViewData = null; scheduleRepaint(); }
        return;
      }
      if (panelSubView === 'sswitch-confirm') {
        if (/^[\r\n]+$/.test(input)) { const n = swPending; panelSubView = null; subViewData = null; requestSwitch(n, false); return; }
        if (input.includes('\x1b')) { panelSubView = 'sswitch'; subViewData = null; scheduleRepaint(); }
        return;
      }
      if (panelSubView === 'sswitch-soft') {
        if (/^[\r\n]+$/.test(input)) { doSoftSwitch(swPending); return; }
        if (input.includes('\x1b')) { panelSubView = 'sswitch'; subViewData = null; scheduleRepaint(); }
        return;
      }
      if (panelSubView === 'sswitch') {
        const n = swTargets.length;
        if (n && input === '\x1b[D') { swIdx = require('./sessionSwitch').cycle(swIdx, -1, n); scheduleRepaint(); return; }
        if (n && input === '\x1b[C') { swIdx = require('./sessionSwitch').cycle(swIdx, 1, n); scheduleRepaint(); return; }
        if (input === '1') { softSwitchSelected(); return; }
        if (input === '2') { hardSwitchSelected(); return; }
        if (input.includes('\x1b') && !/\x1b\[[ABCD]/.test(input)) { panelSubView = null; subViewData = null; scheduleRepaint(); }
        return;
      }
      if (panelSubView === 'switch') {
        if (input.includes('\x1b[A') || hkInput === 'k') {
          if (voidPersistent && Array.isArray(voidPersistent.pool) && voidPersistent.pool.length > 0) {
            switchCursor = (switchCursor - 1 + voidPersistent.pool.length) % voidPersistent.pool.length;
            scheduleRepaint();
          }
          return;
        }
        if (input.includes('\x1b[B') || hkInput === 'j') {
          if (voidPersistent && Array.isArray(voidPersistent.pool) && voidPersistent.pool.length > 0) {
            switchCursor = (switchCursor + 1) % voidPersistent.pool.length;
            scheduleRepaint();
          }
          return;
        }
        if (/^[\r\n]+$/.test(input)) {
          if (onControlAction) {
            Promise.resolve(onControlAction({ type: 'switch', poolIndex: switchCursor }))
              .then(() => {
                // restartSignal.requested is set synchronously inside
                // onControlAction on success (see switchProfile.js); close the
                // wrapper either way — the caller decides relaunch vs return-to-menu.
                closeWrapper();
              })
              .catch(() => { closeWrapper(); });
          }
          return;
        }
        if (input.includes('\x1b')) {
          panelSubView = null;
          subViewData = null;
          scheduleRepaint();
        }
        return;
      }
      // 'omni-model-list' sub-overlay (void-omni-persistent, Phase 2, Alt+M):
      // same "actual list, not static text" treatment as 'switch' immediately
      // above — Up/Down move modelListCursor across modelListSelectable
      // (skipping '── combo ──' header rows), Enter injects the picked raw
      // model id into the running session. Checked before the generic
      // panelSubView branch below for the same reason as 'switch'/mail: its
      // Esc/Enter semantics differ from the plain "Esc or Enter just closes
      // back to the panel" behavior every other read-only sub-overlay uses.
      // Fully inert unless omniPersistentModels is set — this panelSubView
      // value is never reached otherwise (nothing else sets it).
      if (panelSubView === 'omni-model-list') {
        if (input.includes('\x1b[A') || hkInput === 'k') {
          if (modelListSelectable.length > 0) {
            modelListCursor = (modelListCursor - 1 + modelListSelectable.length) % modelListSelectable.length;
            scheduleRepaint();
          }
          return;
        }
        if (input.includes('\x1b[B') || hkInput === 'j') {
          if (modelListSelectable.length > 0) {
            modelListCursor = (modelListCursor + 1) % modelListSelectable.length;
            scheduleRepaint();
          }
          return;
        }
        if (/^[\r\n]+$/.test(input)) {
          const picked = modelListSelectable[modelListCursor];
          // claude: '/model <raw id>' typed + submitted into the live session —
          // confirmed (live-tested) to actually switch the active model, even
          // for ids the native picker doesn't know about (e.g. omniroute combo
          // aliases like 'codex/gpt-5.6-sol').
          if (picked && omniPersistentModels && omniPersistentModels.toolCommand === 'claude') {
            try { child.write('/model ' + picked.modelId + '\r'); } catch {}
          }
          // codex: deliberately does NOT write anything — codex's
          // OPENAI_BASE_URL/OPENAI_API_KEY are confirmed (live-tested) to be
          // ignored by codex entirely (it hits real api.openai.com and 401s),
          // so there is no in-session command that would do anything useful
          // here. That's a separate, already-known, deferred bug — out of
          // scope for this change.
          //
          // Enter closes the WHOLE control panel (togglePanel()), not just
          // this sub-view — unlike Esc/'switch' below, which only backs out
          // to the base panel view. Selecting a model is a completed action:
          // leaving the user sitting in the base panel afterward means a
          // stray extra Enter (an easy slip right after picking a model)
          // would hit the base panel's own Enter binding ("Enter: 홈으로
          // 복귀"), accidentally exiting the whole session back to the void
          // home menu. togglePanel() drops them straight back into the live
          // child session instead, mirroring how the mail-accept flow already
          // calls togglePanel() after a completed action (see closeToChild
          // above).
          togglePanel();
          return;
        }
        if (input.includes('\x1b')) {
          panelSubView = null;
          subViewData = null;
          scheduleRepaint();
        }
        return;
      }
      // ── Mailbox subviews (M key, Phase A) ─────────────────
      // Checked before the generic panelSubView branch below (same reason as
      // 'switch' above): each mail subview is an actual list/menu/editor with
      // its own Esc/Enter semantics, not the "Esc or Enter just closes back to
      // the panel" behavior that help/usage share.
      if (panelSubView === 'mail') {
        // Only two menu items, so up and down both simply toggle between them.
        if (input.includes('\x1b[A') || hkInput === 'k' || input.includes('\x1b[B') || hkInput === 'j') {
          mailCursor = (mailCursor + 1) % 2;
          scheduleRepaint();
          return;
        }
        if (input === '1') mailCursor = 0;
        if (input === '2') mailCursor = 1;
        if (/^[\r\n]+$/.test(input) || input === '1' || input === '2') {
          if (mailCursor === 0) {
            panelSubView = 'mail-inbox';
            mailListCursor = 0;
            mailChecked = new Set();
            subViewData = buildMailInboxOverlay();
          } else {
            panelSubView = 'mail-send';
            mailListCursor = 0;
            subViewData = buildMailSendPickOverlay();
          }
          scheduleRepaint();
          return;
        }
        if (input.includes('\x1b')) {
          panelSubView = null;
          subViewData = null;
          scheduleRepaint();
        }
        return;
      }
      if (panelSubView === 'mail-inbox') {
        const entries = mailInboxEntries || [];
        if (input.includes('\x1b[A') || hkInput === 'k') {
          if (entries.length) mailListCursor = (mailListCursor - 1 + entries.length) % entries.length;
          scheduleRepaint();
          return;
        }
        if (input.includes('\x1b[B') || hkInput === 'j') {
          if (entries.length) mailListCursor = (mailListCursor + 1) % entries.length;
          scheduleRepaint();
          return;
        }
        if (input === ' ') {
          const entry = entries[mailListCursor];
          if (entry) {
            if (mailChecked.has(entry.file)) mailChecked.delete(entry.file);
            else mailChecked.add(entry.file);
            subViewData = buildMailInboxOverlay();
          }
          scheduleRepaint();
          return;
        }
        if (input === '\x01') { // Ctrl+A: select-all / deselect-all toggle
          if (entries.length && mailChecked.size === entries.length) mailChecked.clear();
          else entries.forEach(e => mailChecked.add(e.file));
          subViewData = buildMailInboxOverlay();
          scheduleRepaint();
          return;
        }
        if (/^[\r\n]+$/.test(input)) {
          const entry = entries[mailListCursor];
          if (entry && messaging) {
            messaging.mailbox.markReadOne(entry.file);
            mailDetailFile = entry.file;
            panelSubView = 'mail-detail';
            subViewData = buildMailDetailOverlay(entry.file);
          }
          scheduleRepaint();
          return;
        }
        if (hkInput === 'r' || hkInput === 'R') {
          const targets = mailChecked.size > 0 ? [...mailChecked] : (entries[mailListCursor] ? [entries[mailListCursor].file] : []);
          if (messaging && targets.length) messaging.mailbox.markRead(targets);
          subViewData = buildMailInboxOverlay();
          scheduleRepaint();
          return;
        }
        if (hkInput === 'd' || hkInput === 'D') {
          const targets = [...mailChecked];
          if (messaging && targets.length) {
            messaging.mailbox.deleteMessages(targets);
            mailChecked.clear();
          }
          subViewData = buildMailInboxOverlay();
          const freshLen = mailInboxEntries ? mailInboxEntries.length : 0;
          if (mailListCursor >= freshLen) mailListCursor = Math.max(0, freshLen - 1);
          scheduleRepaint();
          return;
        }
        if (hkInput === 'c' || hkInput === 'C') {
          if (messaging) messaging.mailbox.cleanup(selfMailId());
          mailChecked.clear();
          mailListCursor = 0;
          subViewData = buildMailInboxOverlay();
          scheduleRepaint();
          return;
        }
        // [a] accept — PHASE B. Cursor row's message: route to the seedType-
        // appropriate accept flow (see beginAcceptFlow) before touching the
        // child's input or dispatching anything at all.
        if (hkInput === 'a' || hkInput === 'A') {
          const entry = entries[mailListCursor];
          if (entry && messaging) {
            beginAcceptFlow(entry, 'mail-inbox');
            scheduleRepaint();
          }
          return;
        }
        if (input.includes('\x1b')) {
          panelSubView = 'mail';
          mailCursor = 0;
          subViewData = buildMailMenuOverlay();
          scheduleRepaint();
        }
        return;
      }
      if (panelSubView === 'mail-detail') {
        if (hkInput === 'd' || hkInput === 'D') {
          if (messaging && mailDetailFile) {
            messaging.mailbox.deleteMessages([mailDetailFile]);
            mailChecked.delete(mailDetailFile);
          }
          mailDetailFile = null;
          panelSubView = 'mail-inbox';
          subViewData = buildMailInboxOverlay();
          const freshLen = mailInboxEntries ? mailInboxEntries.length : 0;
          if (mailListCursor >= freshLen) mailListCursor = Math.max(0, freshLen - 1);
          scheduleRepaint();
          return;
        }
        // [a] accept — PHASE B. Currently-open message: same beginAcceptFlow
        // routing as the 'mail-inbox' branch above.
        if (hkInput === 'a' || hkInput === 'A') {
          if (mailDetailFile && messaging) {
            const entry = (mailInboxEntries || []).find(e => e.file === mailDetailFile);
            if (entry) {
              beginAcceptFlow(entry, 'mail-detail');
              scheduleRepaint();
            }
          }
          return;
        }
        if (input.includes('\x1b')) {
          mailDetailFile = null;
          panelSubView = 'mail-inbox';
          subViewData = buildMailInboxOverlay();
          scheduleRepaint();
        }
        return;
      }
      // [a] accept — landing session picker, seedType 'resume' only. A
      // 'resume' payload has no credentials of its own (see resumeFork.js
      // header) — the receiver must pick one of THEIR OWN claude sessions as
      // the landing configDir before acceptSeed() can run.
      if (panelSubView === 'mail-accept-session') {
        const sessions = mailAcceptSessions || [];
        if (input.includes('\x1b[A') || hkInput === 'k') { if (sessions.length) mailListCursor = (mailListCursor - 1 + sessions.length) % sessions.length; scheduleRepaint(); return; }
        if (input.includes('\x1b[B') || hkInput === 'j') { if (sessions.length) mailListCursor = (mailListCursor + 1) % sessions.length; scheduleRepaint(); return; }
        if (/^[\r\n]+$/.test(input)) {
          const session = sessions[mailListCursor];
          if (session) {
            mailAcceptLandingSession = session;
            mailAcceptPromptText = describeAcceptPreview(mailAcceptEntry);
            panelSubView = 'mail-accept-confirm';
            subViewData = buildMailAcceptConfirmOverlay(mailAcceptPromptText);
          }
          scheduleRepaint();
          return;
        }
        if (input.includes('\x1b')) {
          const returnView = mailAcceptReturnView || 'mail-inbox';
          panelSubView = returnView;
          subViewData = returnView === 'mail-detail' ? buildMailDetailOverlay(mailDetailFile) : buildMailInboxOverlay();
          mailAcceptEntry = null;
          mailAcceptReturnView = null;
          scheduleRepaint();
        }
        return;
      }
      // [a] accept — PHASE B double-confirm popup. Enter dispatches via
      // resumeFork.acceptSeed(mailAcceptEntry, ctx), branching on seedType:
      //   msg          → child.write(directive.promptText) — same UX as before
      //                   (no trailing newline; user presses Enter themselves),
      //                   then closes the panel so focus returns to the child.
      //   resume-fork  → registers a NEW named session (jsonl copied under a
      //                   fresh uuid); does NOT auto-launch. Shows a flash and
      //                   returns to the mail menu (not the child) so the user
      //                   actually sees the confirmation.
      //   resume       → copies the jsonl into the chosen landing configDir
      //                   (same uuid), acks the message, and locks the source
      //                   session — all inside acceptSeed(). Immediate-restart:
      //                   sets mailRestartSignal.requested and closeWrapper()s;
      //                   the runXtermWrapped loop wrapper (bottom of file)
      //                   relaunches into the landing configDir + `--resume`.
      // Esc cancels back to whichever mail subview opened it, dispatching
      // nothing.
      if (panelSubView === 'mail-accept-confirm') {
        if (/^[\r\n]+$/.test(input)) {
          const entry = mailAcceptEntry;
          let closeToChild = false;
          let triggerRestart = false;
          if (entry && messaging) {
            try {
              if (entry.seedType === 'msg') {
                const directive = messaging.resumeFork.acceptSeed(entry, {});
                if (directive.promptText) { try { child.write(directive.promptText); } catch {} }
                try { messaging.mailbox.markReadOne(entry.file); } catch {}
                closeToChild = true;
              } else if (entry.seedType === 'resume-fork') {
                const directive = messaging.resumeFork.acceptSeed(entry, { acceptedBy: selfMailId() });
                mailFlash = `✓ 포크된 세션 '${directive.session.name}' 생성됨 — 메뉴에서 실행`;
                try { messaging.mailbox.markReadOne(entry.file); } catch {}
              } else if (entry.seedType === 'resume') {
                const landing = mailAcceptLandingSession;
                if (!landing || !landing.configDir) {
                  mailFlash = '✗ 이관받을 세션을 선택하지 못했습니다';
                } else {
                  // acceptSeed() copies the source jsonl into landing.configDir
                  // (same uuid), acks the message, and locks the source
                  // session. directive = {kind:'switch', configDir,
                  // resumeSessionId, cwd} — configDir here is the LANDING
                  // SESSION'S OWN configDir (not the void-persistent pool's shared
                  // persistDir), which is exactly what mailRestartSignal +
                  // the runXtermWrapped loop wrapper are built to consume.
                  const directive = messaging.resumeFork.acceptSeed(entry, {
                    targetConfigDir: landing.configDir,
                    messageHandle: entry.file,
                    acceptedBy: selfMailId(),
                  });
                  try { messaging.mailbox.markReadOne(entry.file); } catch {}
                  if (mailRestartSignal) {
                    // Immediate-restart — hand the directive off to the loop
                    // wrapper and tear this child down; see runXtermWrapped
                    // (bottom of file) for the relaunch itself.
                    mailRestartSignal.requested = {
                      configDir: directive.configDir,
                      resumeSessionId: directive.resumeSessionId,
                      cwd: directive.cwd,
                      landingName: landing.name,
                    };
                    triggerRestart = true;
                  } else {
                    // Defensive fallback only — mailRestartSignal is always set
                    // by this file's own runXtermWrapped wrapper, so this path
                    // is unreachable in practice. Kept for safety in case
                    // runXtermWrappedOnce is ever invoked without it.
                    mailFlash = `✓ 세션 이관 완료 — '${landing.name}' 에서 실행하면 이어집니다`;
                  }
                }
              }
            } catch (e) {
              mailFlash = `✗ 수락 실패: ${(e && e.message) || e}`;
            }
          }
          mailAcceptEntry = null;
          mailAcceptPromptText = null;
          mailAcceptReturnView = null;
          mailAcceptLandingSession = null;
          mailAcceptSessions = null;
          if (triggerRestart) {
            closeWrapper();
          } else if (closeToChild) {
            togglePanel();
          } else {
            panelSubView = 'mail';
            mailCursor = 0;
            subViewData = buildMailMenuOverlay();
            scheduleRepaint();
          }
          return;
        }
        if (input.includes('\x1b')) {
          const returnView = mailAcceptReturnView || 'mail-inbox';
          panelSubView = returnView;
          subViewData = returnView === 'mail-detail' ? buildMailDetailOverlay(mailDetailFile) : buildMailInboxOverlay();
          mailAcceptEntry = null;
          mailAcceptPromptText = null;
          mailAcceptReturnView = null;
          mailAcceptLandingSession = null;
          scheduleRepaint();
        }
        return;
      }
      if (panelSubView === 'mail-send') {
        const peers = mailPeers || [];
        const count = peers.length + 1; // +1 for the broadcast option
        if (input.includes('\x1b[A') || hkInput === 'k') { mailListCursor = (mailListCursor - 1 + count) % count; scheduleRepaint(); return; }
        if (input.includes('\x1b[B') || hkInput === 'j') { mailListCursor = (mailListCursor + 1) % count; scheduleRepaint(); return; }
        if (/^[\r\n]+$/.test(input)) {
          mailSendTarget = mailListCursor === peers.length ? '*' : (peers[mailListCursor] ? peers[mailListCursor].id : null);
          const pickedRemote = peers[mailListCursor] && peers[mailListCursor].remote;
          if (mailSendTarget && pickedRemote) {
            // 원격 대상: 일반 메시지만(resume/resume-fork 시드는 로컬 파일 포인터라 호스트 간에 무효) — 종류/태그 단계 생략
            mailSendTarget = 'remote:' + mailSendTarget;
            mailSeedType = 'msg'; mailTaskId = 'general'; mailTaskBuf = 'general'; mailResumePointer = null;
            mailComposeBuf = '';
            panelSubView = 'mail-send-compose';
            subViewData = buildMailComposeOverlay();
          } else if (mailSendTarget) {
            mailSeedType = 'msg';
            mailListCursor = 0;
            panelSubView = 'mail-send-seedtype';
            subViewData = buildMailSeedTypeOverlay();
          }
          scheduleRepaint();
          return;
        }
        if (input.includes('\x1b')) {
          panelSubView = 'mail';
          mailCursor = 1;
          subViewData = buildMailMenuOverlay();
          scheduleRepaint();
        }
        return;
      }
      // ── SEND step (b): seedType picker ──────────────────
      if (panelSubView === 'mail-send-seedtype') {
        const count = SEED_TYPE_CHOICES.length;
        if (input.includes('\x1b[A') || hkInput === 'k') { mailListCursor = (mailListCursor - 1 + count) % count; scheduleRepaint(); return; }
        if (input.includes('\x1b[B') || hkInput === 'j') { mailListCursor = (mailListCursor + 1) % count; scheduleRepaint(); return; }
        if (/^[\r\n]+$/.test(input)) {
          mailSeedType = (SEED_TYPE_CHOICES[mailListCursor] || SEED_TYPE_CHOICES[0]).value;
          mailTaskBuf = mailTaskId || 'general';
          panelSubView = 'mail-send-task';
          subViewData = buildMailTaskOverlay();
          scheduleRepaint();
          return;
        }
        if (input.includes('\x1b')) {
          panelSubView = 'mail-send';
          subViewData = buildMailSendPickOverlay();
          scheduleRepaint();
        }
        return;
      }
      // ── SEND step (c): task 태그 선택/입력 ────────────────
      if (panelSubView === 'mail-send-task') {
        if (input.includes('\x1b[A') || input.includes('\x1b[B')) {
          const options = (mailTaskOptions && mailTaskOptions.length) ? mailTaskOptions : ['general'];
          const curIdx = options.indexOf(mailTaskBuf);
          let idx = curIdx === -1 ? 0 : curIdx;
          idx = input.includes('\x1b[A') ? (idx - 1 + options.length) % options.length : (idx + 1) % options.length;
          mailTaskBuf = options[idx];
          subViewData = buildMailTaskOverlay();
          scheduleRepaint();
          return;
        }
        if (input.includes('\x1b')) {
          panelSubView = 'mail-send-seedtype';
          subViewData = buildMailSeedTypeOverlay();
          scheduleRepaint();
          return;
        }
        if (/^[\r\n]+$/.test(input)) {
          mailTaskId = mailTaskBuf.trim() || 'general';
          if (mailSeedType === 'msg') {
            mailComposeBuf = '';
            mailResumePointer = null;
            panelSubView = 'mail-send-compose';
            subViewData = buildMailComposeOverlay();
          } else {
            mailListCursor = 0;
            panelSubView = 'mail-send-session';
            subViewData = buildMailSessionPickOverlay();
          }
          scheduleRepaint();
          return;
        }
        if (input === '\x7f' || input === '\b') {
          mailTaskBuf = mailTaskBuf.slice(0, -1);
          subViewData = buildMailTaskOverlay();
          scheduleRepaint();
          return;
        }
        {
          let appended = '';
          for (const ch of input) {
            const cp = ch.codePointAt(0);
            if (cp !== undefined && cp >= 0x20 && cp !== 0x7f) appended += ch;
          }
          if (appended) {
            mailTaskBuf += appended;
            subViewData = buildMailTaskOverlay();
            scheduleRepaint();
          }
        }
        return;
      }
      // ── SEND step (d): 공유할 내 세션 선택 (resume/resume-fork 전용) ──────
      if (panelSubView === 'mail-send-session') {
        const sessions = mailSessions || [];
        if (input.includes('\x1b[A') || hkInput === 'k') { if (sessions.length) mailListCursor = (mailListCursor - 1 + sessions.length) % sessions.length; scheduleRepaint(); return; }
        if (input.includes('\x1b[B') || hkInput === 'j') { if (sessions.length) mailListCursor = (mailListCursor + 1) % sessions.length; scheduleRepaint(); return; }
        if (/^[\r\n]+$/.test(input)) {
          const session = sessions[mailListCursor];
          if (session) {
            let pointer = null;
            try {
              pointer = messaging.resumeFork.buildResumePointer(session, { cwd: process.cwd() });
            } catch (e) {
              // No resumable sessionId found — abort the send with a clear
              // message rather than proceeding with a broken pointer.
              mailFlash = `✗ '${session.name}' 에서 resume 가능한 세션을 찾지 못했습니다`;
              mailSendTarget = null; mailSeedType = 'msg'; mailTaskId = 'general'; mailTaskBuf = 'general';
              mailResumePointer = null;
              panelSubView = 'mail';
              mailCursor = 0;
              subViewData = buildMailMenuOverlay();
              scheduleRepaint();
              return;
            }
            mailResumePointer = pointer;
            mailComposeBuf = mailSeedType === 'resume-fork'
              ? `세션 포크 공유: ${session.name}`
              : `이어서 진행해주세요: ${session.name}`;
            panelSubView = 'mail-send-compose';
            subViewData = buildMailComposeOverlay();
          }
          scheduleRepaint();
          return;
        }
        if (input.includes('\x1b')) {
          panelSubView = 'mail-send-task';
          subViewData = buildMailTaskOverlay();
          scheduleRepaint();
        }
        return;
      }
      if (panelSubView === 'mail-send-compose') {
        if (input.includes('\x1b')) {
          mailComposeBuf = '';
          mailSeedType = 'msg'; mailTaskId = 'general'; mailTaskBuf = 'general'; mailResumePointer = null;
          panelSubView = 'mail-send';
          subViewData = buildMailSendPickOverlay();
          scheduleRepaint();
          return;
        }
        if (/^[\r\n]+$/.test(input)) {
          if (messaging && mailSendTarget && mailComposeBuf.trim().length > 0) {
            const seedType = mailSeedType;
            const payload = seedType === 'msg' ? null : mailResumePointer;
            const task_id = mailTaskId;
            if (String(mailSendTarget).startsWith('remote:')) {
              // 원격: 보낼 편지함에 넣기만 한다 — 실제 전송/ack 는 연결을 쥔 프로세스가 하므로 "전달됨" 이라고 말하지 않는다
              try {
                const r = require('./link/state').sendRemote(mailSendTarget.slice(7), mailComposeBuf, { fromInstance: selfMailId(), fromLabel: messaging.registry.selfIdentity().label });
                mailFlash = !r.ok ? `✗ ${r.error}` : (r.online ? '⏳ 원격 큐에 저장됨 — 곧 전송됩니다 (전달 확인 전)' : '⏳ 원격 큐에 저장됨 — 상대 오프라인, 연결되면 전송됩니다');
              } catch { mailFlash = '✗ 발송 실패'; }
            } else if (seedType === 'msg' || payload) {
              try {
                if (mailSendTarget === '*') messaging.mailbox.broadcast(mailComposeBuf, { registry: messaging.registry, seedType, payload, task_id });
                else messaging.mailbox.sendTo(mailSendTarget, mailComposeBuf, { registry: messaging.registry, seedType, payload, task_id });
                mailFlash = '✓ 메시지를 보냈습니다';
              } catch { mailFlash = '✗ 발송 실패'; }
            } else {
              mailFlash = '✗ 공유할 세션 정보가 없습니다';
            }
          }
          mailComposeBuf = '';
          mailSendTarget = null;
          mailSeedType = 'msg';
          mailTaskId = 'general';
          mailTaskBuf = 'general';
          mailResumePointer = null;
          panelSubView = 'mail';
          mailCursor = 0;
          subViewData = buildMailMenuOverlay();
          scheduleRepaint();
          return;
        }
        if (input === '\x7f' || input === '\b') {
          mailComposeBuf = mailComposeBuf.slice(0, -1);
          subViewData = buildMailComposeOverlay();
          scheduleRepaint();
          return;
        }
        // Accumulate printable characters only; drop other control/escape bytes.
        let appended = '';
        for (const ch of input) {
          const cp = ch.codePointAt(0);
          if (cp !== undefined && cp >= 0x20 && cp !== 0x7f) appended += ch;
        }
        if (appended) {
          mailComposeBuf += appended;
          subViewData = buildMailComposeOverlay();
          scheduleRepaint();
        }
        return;
      }
      // Sub-overlay (help/usage) active: Esc OR Enter closes JUST the overlay,
      // back to the panel base view — never terminates the session.
      if (panelSubView) {
        if (input.includes('\x1b') || /[\r\n]/.test(input)) {
          panelSubView = null;
          subViewData = null;
          usageEntries = null;
          scheduleRepaint();
        }
        return;
      }
      // Alt+M (void-omni-persistent, Phase 2) — opens the model list. A NEW,
      // separate key from 'M' (which always means messaging, unconditionally
      // — see the reverted override above). Terminals deliver Alt+letter as a
      // 2-byte ESC-prefixed sequence: '\x1bm' / '\x1bM' (ESC 0x1b + the ASCII
      // letter). MUST be checked here, before the bare-Escape
      // togglePanel() line directly below — that check uses input.includes
      // ('\x1b'), which '\x1bm' also contains, so placing this any later would
      // let a lone Escape swallow Alt+M every time before this line ever ran.
      //
      // Split-chunk risk: could the ESC byte and the 'm' byte arrive in two
      // separate onStdin() calls (data events), making the exact-match check
      // below miss and fall through to bare-Escape togglePanel() on the lone
      // ESC — closing the panel — before the trailing 'm' arrives as a stray
      // character typed into the child? This file already has a buffering
      // mechanism for exactly this class of problem (escBuf/escTimer/
      // ESC_PREFIXES, further below) — but it exists specifically because
      // PgUp/PgDn's 4-byte CSI sequences (\x1b[5~ / \x1b[6~) were OBSERVED to
      // split across pty-relay chunk boundaries on Linux/WSL (see that
      // mechanism's comment). That buffering also only runs OUTSIDE
      // `panelOpen` (this whole block returns before ever reaching it), so it
      // would not protect this check even if the same fragmentation applied
      // here. Alt+letter is different in kind, not just length: it is
      // synthesized by the local terminal emulator itself from a single
      // physical keychord (not a variable-length CSI reply relayed byte-by-
      // byte), so real terminals — including Windows Terminal/ConPTY and WSL
      // ttys, this app's actual targets — write it as one atomic 2-byte
      // sequence in one syscall. Judgment call: this is a negligible,
      // unobserved risk, not worth adding a second buffering window (which
      // would also add latency to the far more common bare-Escape
      // close-panel keypress). Left as a direct exact-match check.
      if (omniPersistentModels && (input === '\x1bm' || input === '\x1bM')) {
        panelSubView = 'omni-model-list';
        modelListCursor = 0;
        const built = buildOmniModelListOverlay(omniPersistentModels);
        subViewData = built.lines;
        modelListSelectable = built.selectable;
        scheduleRepaint();
        return;
      }
      if (input.includes('\x1b')) { togglePanel(); return; }
      if (/^[hH]+$/.test(hkInput)) {
        panelSubView = 'help';
        subViewData = buildHelpOverlay();
        scheduleRepaint();
        return;
      }
      if (/^[uU]+$/.test(hkInput)) {
        panelSubView = 'usage';
        subViewData = buildUsageOverlaySync();
        scheduleRepaint();
        startUsageRefresh();
        return;
      }
      // 'S' (void-persistent, phase 1) — only reachable when the caller opted in
      // via opts.voidPersistent; otherwise falls through unmatched, same as
      // any other unbound key already does.
      if (voidPersistent && /^[sS]+$/.test(hkInput)) {
        panelSubView = 'switch';
        subViewData = buildSwitchOverlay();
        scheduleRepaint();
        return;
      }
      if (sessionSwitch && /^[sS]+$/.test(hkInput)) {
        openSessionSwitch();
        return;
      }
      if (reboot && /^[rR]+$/.test(hkInput)) {
        if (rebootWaiting) { rebootWaiting = false; rebootStatus = ''; flash('재기동 취소'); return; }
        panelSubView = 'reboot'; subViewData = null; scheduleRepaint();
        return;
      }
      // 'X' (void-persistent, phase 2) — toggles void_persistent:switcher.autoMode.
      // Only reachable when the caller opted in via opts.voidPersistent;
      // otherwise falls through unmatched, same as the S-key above.
      if (voidPersistent && /^[xX]+$/.test(hkInput)) {
        try {
          const configDb = require('./configDb');
          const current = configDb.getVoidPersistentSwitcher();
          current.autoMode = !current.autoMode;
          configDb.setVoidPersistentSwitcher(current);
          voidPersistent.autoMode = current.autoMode;
        } catch {}
        scheduleRepaint();
        return;
      }
      // 'M' (Phase A, first-class) — only reachable when lib/messaging loaded
      // successfully; otherwise falls through unmatched like any other unbound
      // key already does, same defensive pattern as the S-key above.
      if (messaging && /^[mM]+$/.test(hkInput)) {
        panelSubView = 'mail';
        mailCursor = 0;
        subViewData = buildMailMenuOverlay();
        scheduleRepaint();
        return;
      }
      if (/^[\r\n]+$/.test(input)) { closeWrapper(); return; }
      return;
    }
    if (ESC_PREFIXES.includes(input)) {
      escBuf = input;
      escTimer = setTimeout(flushEscBuf, 25);
      return;
    }
    child.write(input);
  };
  // 도구의 첫 출력 전까지 프레임 안에 "launching …" 스피너 표시(첫 데이터에서 term 을 비우고 교체).
  let launchTimer = null;
  const stopLaunchPlaceholder = () => {
    require('./launchTrace').finish(); // 도구 첫 출력 도달 — 기록 마감(중복 호출은 no-op)
    if (!launchTimer) return;
    clearInterval(launchTimer); launchTimer = null;
    term.reset();
  };
  if (opts.launchLabel) {
    let f = 0;
    const FR = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    const tick = () => {
      const tr = require('./launchTrace'), st = tr.status();
      const rows = [`${FR[f++ % FR.length]} launching ${opts.launchLabel}…`];
      if (st) rows.push(st.label || '', ...tr.progressLines(st));
      term.write('\x1b[2J\x1b[H\x1b[2m ' + rows.join('\r\n ') + '\x1b[0m', scheduleRepaint);
    };
    launchTimer = setInterval(tick, 100);
    tick();
  }

  const onData = data => {
    lastOutputAt = Date.now();
    stopLaunchPlaceholder();
    // The child's raw escapes only feed the virtual Terminal; nothing else
    // reaches the real terminal. Relay just the mouse-tracking mode toggles so
    // the outer terminal actually enables mouse reporting / wheel scroll.
    const str = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    // A DECSET mouse toggle can land split across two pty chunks (observed on
    // Linux/WSL, same as the ESC_PREFIXES case below); reassemble a trailing
    // partial prefix with the next chunk, purely for detection purposes.
    let detectStr = str;
    if (mouseSeqBuf) {
      detectStr = mouseSeqBuf + str;
      mouseSeqBuf = '';
      if (mouseSeqTimer) { clearTimeout(mouseSeqTimer); mouseSeqTimer = null; }
    }
    // Relay the child's tracking toggles (and focus reporting) to the outer
    // terminal. Encoding toggles (1005/1015/1016) are NOT relayed: the outer
    // terminal is always forced into SGR and the wrapper re-encodes per child.
    const relay = [];
    for (const m of detectStr.matchAll(/\x1b\[\?([\d;]+)([hl])/g)) {
      const params = m[1].split(';').map(Number);
      mouseCopy.trackModes(childModes, params, m[2] === 'h');
      for (const p of params) {
        if (p >= 1000 && p <= 1004) relay.push(`\x1b[?${p}${m[2]}`);
        if (p >= 1000 && p <= 1003 && m[2] === 'h') relay.push('\x1b[?1006h');
      }
    }
    // Child-managed tools own their DECSET lifecycle. Wrapper-managed tools
    // must keep reporting enabled even if the child emits a disable sequence.
    if (relay.length && !inputProfile.wrapperMouse) process.stdout.write(relay.join(''));
    const tail = /\x1b(?:\[(?:\?[\d;]*)?)?$/.exec(detectStr);
    if (tail) {
      mouseSeqBuf = tail[0];
      mouseSeqTimer = setTimeout(() => { mouseSeqBuf = ''; mouseSeqTimer = null; }, 25);
    }
    // The headless terminal swallows OSC 52, so relay the child's clipboard WRITES
    // (never queries) to the outer terminal; that is the path that reaches the
    // user's own machine over SSH/Orca.
    for (const b64 of osc52Tap.push(str)) {
      try { process.stdout.write(require('./clipboard').buildOsc52B64(b64)); } catch {}
    }
    if (sel && sel.done) dropSel(); // output changed under a finished selection: do not leave a stale highlight
    // term.write parses asynchronously; repaint only after the parser has
    // consumed this chunk so buffer.active is up to date.
    term.write(data, scheduleRepaint);
  };

  // ── Debounced resize (drag-resize must not spam repaints) ─
  let resizeTimer = null;
  function applyResize() {
    resizeTimer = null;
    const nc = process.stdout.columns || 80;
    const nr = process.stdout.rows    || 24;
    if (nr < 8 || nc < 20) return;
    cols = nc; rows = nr;
    const d = currentDims();
    term.resize(d.ptycols, d.ptyrows);
    child.resize(d.ptycols, d.ptyrows);
    dropSel();
    process.stdout.write('\x1b[2J\x1b[H'); // clear once at the new physical size
    scheduleRepaint();
  }
  const onResize = () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(applyResize, 50);
  };

  process.stdin.on('data', onStdin);
  child.onData(onData);
  process.stdout.on('resize', onResize);

  // Keep the clock/bars alive while idle (mirrors runWrapped's barTimer).
  // Phase 2 (auto-mode): the same ~1s tick also polls for a pending
  // background auto-switch (set by lib/void-persistent/autoSwitchDriver.js from
  // the usageWarmup poller, which has no attached TTY/PTY of its own) and, if
  // present, drives it through the exact same onControlAction({type:'switch'})
  // path the manual 'S' key uses — restartSignal + closeWrapper() below make
  // runVoidPersistentSession relaunch with the new creds + --resume. Guarded by
  // autoRestartInFlight so an in-progress switch is never re-triggered by the
  // next tick before closeWrapper() actually tears this wrapper down.
  let autoRestartInFlight = false;
  const pollAutoSwitch = () => {
    if (!pollPendingRestart || !onControlAction || autoRestartInFlight) return;
    let pending;
    try { pending = pollPendingRestart(); } catch { pending = null; }
    if (!pending || typeof pending.poolIndex !== 'number') return;
    autoRestartInFlight = true;
    Promise.resolve(onControlAction({ type: 'switch', poolIndex: pending.poolIndex }))
      .then(() => { closeWrapper(); })
      .catch(() => { closeWrapper(); });
  };
  // 자동 세션 전환: 설정이 꺼져 있으면 pollAuto 가 즉시 null (lib/sessionSwitch.js).
  const pollSessionSwitch = () => {
    if (!sessionSwitch || switchInFlight || closeRequested) return;
    let to = null; try { to = sessionSwitch.pollAuto(); } catch {}
    if (to) requestSwitch(to, true);
  };
  const barTimer = liveBars ? setInterval(() => { scheduleRepaint(); pollAutoSwitch(); pollSessionSwitch(); pollReboot(); }, 1000) : null;

  scheduleRepaint();

  await new Promise(resolve => {
    child.onExit(evt => resolve(evt || {}));
  });

  // ── Teardown (mirrors runWrapped) ───────────────────────
  done = true;
  if (barTimer) clearInterval(barTimer);
  if (reboot && mailRestartSignal) {
    setRebootHandler(null);
    try { require('./messaging/registry').updateSelf({ reboot: false }); } catch {}
  }
  if (startInputTimer) clearInterval(startInputTimer);
  if (consentTimer) clearInterval(consentTimer);
  if (launchTimer) clearInterval(launchTimer);
  if (resizeTimer) clearTimeout(resizeTimer);
  if (escTimer) clearTimeout(escTimer);
  if (mouseSeqTimer) clearTimeout(mouseSeqTimer);
  if (flashTimer) clearTimeout(flashTimer);
  process.stdin.removeListener('data', onStdin);
  process.stdout.removeListener('resize', onResize);
  try { term.dispose(); } catch {}
  if (!inputProfile.wrapperMouse) process.stdout.write('\x1b[?1007h'); // undo the entry-time disable above
  process.stdout.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l\x1b[r\x1b[2J\x1b[H\x1b[?25h\x1b[?1049l');
  if (canSetRawMode && !prevRaw) process.stdin.setRawMode(false); // after the mouse-off above (see entry)
  // Returning true means the wrapper successfully owned the child lifecycle.
  // A non-zero Codex exit is a tool result, not a wrapper startup failure;
  // returning false here would make runner.js launch Codex again directly.
  return true;
}

// SIGUSR2(데몬의 "모든 void 재기동")는 프로세스에 리스너가 없으면 프로세스를 죽인다. 그래서 리스너는 한 번만 달고 두고(전환 루프의 틈새에도 안전),
// 지금 활성 래퍼의 핸들러만 갈아 끼운다.
let rebootHandler = null, rebootListening = false;
function setRebootHandler(fn) {
  rebootHandler = fn;
  if (fn && !rebootListening) { rebootListening = true; process.on(require('./voidReboot').REBOOT_SIGNAL, () => { try { if (rebootHandler) rebootHandler(); } catch {} }); }
}

// ── generalized restart seam (mail 'resume' accept immediate-switch) ──────
// Thin loop wrapper around runXtermWrappedOnce (the huge, stateful function
// above). This is the ONLY exported entry point — runner.js and
// switchProfile.js both keep calling `runXtermWrapped` exactly as before,
// completely unaware this loop exists underneath.
//
// Each iteration hands runXtermWrappedOnce a fresh, private
// mailRestartSignal box via opts.__mailRestartSignal. If the mail-accept
// 'resume' confirm handler (inside runXtermWrappedOnce) sets
// `.requested = {configDir, resumeSessionId, cwd, landingName}` and tears the
// child down (closeWrapper()), this loop sees it once the call resolves and
// relaunches into CLAUDE_CONFIG_DIR=configDir + `--resume <resumeSessionId>` —
// an immediate in-place session switch instead of "land it, resume from the
// menu". Any other exit (normal quit, void-persistent-switch S-key, auto-mode
// restart) leaves .requested null, so the loop returns the boolean exactly
// like the old single-shot function did.
//
// This is INDEPENDENT of opts.voidPersistent/onControlAction/opts.restartSignal
// — lib/void-persistent/switchProfile.js owns its own external while(true) loop
// around this same exported function and never sets/reads
// opts.__mailRestartSignal, so its S-key switch flow is byte-identical to
// before this change.
//
// cwd is intentionally left alone across a relaunch (env/cwd of THIS void
// process do not change) — this mirrors switchProfile.js's existing
// convention of never chdir'ing between switches. The copied jsonl's
// project-slug directory only resolves correctly on `--resume` if the
// receiving process's cwd already matches pointer.cwd (a known, pre-existing
// limitation documented in lib/messaging/resumeFork.js's header — not
// something this pass introduces or attempts to fix).
async function runXtermWrapped(tool, env, label, opts = {}) {
  let currentTool = tool;
  let currentEnv = env;
  let currentLabel = label;
  for (;;) {
    const mailRestartSignal = { requested: null };
    const wrapped = await runXtermWrappedOnce(currentTool, currentEnv, currentLabel, { ...opts, __mailRestartSignal: mailRestartSignal });
    const req = mailRestartSignal.requested;
    if (!req) return wrapped;
    if (req.reboot) {
      // 재기동: child 가 내려갔다(기록 flush 완료). 저장할 명령을 쓰고 전용 코드로 종료 → bootstrap(부모)이 새 코드로 다시 띄운다.
      const VR = require('./voidReboot');
      let spec = null; try { spec = opts.reboot.spec(); } catch {}
      if (spec && process.env[VR.ENV_FILE]) {
        try { VR.writeRestartFile(process.env[VR.ENV_FILE], spec); process.exit(VR.RESTART_CODE); } catch {}
      }
      return wrapped; // 쓰기 실패 시 평소처럼 종료(메뉴로 복귀)
    }
    if (req.switchTo) {
      // 세션 전환: child 가 내려간 뒤(기록 flush 완료) 세션 id 를 해석해 다른 프로필 로그인으로 같은 cwd 에서 --resume.
      const sw = opts.sessionSwitch;
      const p = sw && (sw.prepare(req.switchTo, { auto: req.auto }) || sw.prepare(sw.current)); // 실패하면 원래 프로필로 복귀
      if (!p) return wrapped;
      currentEnv = p.env;
      currentTool = { command: tool.command, args: p.args };
      currentLabel = p.label;
      opts = { ...opts, sessionKey: p.sessionKey, __startNotice: p.notice, __startInput: p.prompt, __consentNotice: p.consentNotice };
      continue;
    }
    opts = { ...opts, __startNotice: null, __startInput: '', __consentNotice: '' };
    currentEnv = { ...currentEnv, CLAUDE_CONFIG_DIR: req.configDir };
    // A linked API token (lib/runner.js's applySessionEnv, session.tokenService/
    // tokenAlias) belongs to the PREVIOUS session's env, not the landing one —
    // drop it so the relaunched child falls back to the landing configDir's own
    // .credentials.json instead of silently reusing a mismatched token.
    delete currentEnv.CLAUDE_CODE_OAUTH_TOKEN;
    currentTool = buildMailRestartTool(tool, req);
    currentLabel = buildMailRestartLabel(label, req);
  }
}

function getInputProfile(toolCommand, opts = {}) {
  if (opts.forceWrapperMouse) {
    return {
      name: toolCommand || 'default',
      wrapperMouse: true,
      // Button events plus SGR coordinates. SGR reports wheel turns as
      // CSI <64/65;col;row M instead of terminal-generated arrow keys.
      mouseEnable: '\x1b[?1002h\x1b[?1006h',
    };
  }
  switch (toolCommand) {
    case 'codex':
      return {
        name: 'codex',
        wrapperMouse: true,
        // Button events plus SGR coordinates. SGR reports wheel turns as
        // CSI <64/65;col;row M instead of terminal-generated arrow keys.
        mouseEnable: '\x1b[?1002h\x1b[?1006h',
      };
    case 'agy':
      return {
        name: 'agy',
        wrapperMouse: true,
        mouseEnable: '\x1b[?1002h\x1b[?1006h',
      };
    case 'claude':
      return { name: 'claude', wrapperMouse: false, mouseEnable: '' };
    default:
      return { name: 'default', wrapperMouse: false, mouseEnable: '' };
  }
}

// composite/cellSgr/ptyDims are exported for the _spike evidence harness so the
// exact production render path can be validated against real programs. They are
// not part of the runner's public contract (only runXtermWrapped is called).
module.exports = {
  runXtermWrapped, composite, cellSgr, ptyDims, applyTheme, getInputProfile, buildMailAcceptPrompt,
  // 순수 헬퍼 — 유닛 테스트 전용 export(node-pty/@xterm/headless 를 require 하지
  // 않으므로 그 둘이 설치되어 있지 않은 환경에서도 안전하게 테스트 가능).
  buildMailRestartTool, buildMailRestartLabel,
  charWidth, textWidth, toolGlyph, padIconCol, topBar, bottomBar,
};
