'use strict';

/*
 * model-proxy Phase 2 — tool name / tool-call-id purity helpers.
 *
 * Spec: docs/model-proxy-adapter-design.md §8 ("교차 관심사 소유권").
 *
 * These are pure functions, no I/O, no clocks — adapters call them but the mechanism (sort ->
 * truncate -> collision suffix -> reverse map) is provider-agnostic and lives here so it is
 * shared and, per the design doc, the SAME function is used on both the request direction
 * (tool_use.id / tool_result.tool_use_id) and the response direction for tool_call ids —
 * that symmetry is the entire basis of correlation surviving a round trip.
 */

const crypto = require('crypto');

// ── buildToolNameMap ─────────────────────────────────────────────────────────────────────────
/*
 * Deterministically maps an array of Anthropic tool names (as declared in the request's
 * tools[]) to provider-safe short names within `maxLen` characters.
 *
 * Mechanism (§8, provider-agnostic):
 *   1. Sort the incoming names (stable, lexicographic) so assignment is independent of the
 *      order tools[] happened to arrive in — this is what makes the mapping deterministic
 *      across calls and stable under reordering of the input list.
 *   2. For an MCP tool name of the form "mcp__...__<leaf>", preserve the leaf (the part after
 *      the LAST "__") by reconstructing as "mcp__<leaf>" before length-limiting. This keeps
 *      MCP tool identity legible even when truncated.
 *   3. Truncate to maxLen.
 *   4. If truncation collides two or more original names onto the same short name, disambiguate
 *      with "_1", "_2", ... suffixes — cutting further into the base (not appending past maxLen)
 *      so the final name still fits within maxLen.
 *   5. Build the reverse map (short -> original) alongside the forward map.
 *
 * Returns { forward: Map<original, short>, reverse: Map<short, original> }.
 */
function mcpLeafName(name) {
  if (typeof name !== 'string') return name;
  const marker = '__';
  const lastIdx = name.lastIndexOf(marker);
  if (name.startsWith('mcp__') && lastIdx > 0 && lastIdx + marker.length < name.length) {
    const leaf = name.slice(lastIdx + marker.length);
    return `mcp__${leaf}`;
  }
  return name;
}

function buildToolNameMap(toolNames, maxLen = 64) {
  const forward = new Map();
  const reverse = new Map();
  if (!Array.isArray(toolNames)) return { forward, reverse };

  // dedupe while preserving first occurrence's original casing/spelling; sort for determinism
  const unique = [...new Set(toolNames.filter((n) => typeof n === 'string'))].sort();

  const used = new Set();
  for (const original of unique) {
    const candidateBase = mcpLeafName(original).slice(0, maxLen);
    let short = candidateBase;
    if (used.has(short)) {
      let n = 1;
      // cut the base down so "<base>_<n>" still fits within maxLen
      for (;;) {
        const suffix = `_${n}`;
        const cutBase = candidateBase.slice(0, Math.max(0, maxLen - suffix.length));
        const attempt = `${cutBase}${suffix}`;
        if (!used.has(attempt)) {
          short = attempt;
          break;
        }
        n += 1;
      }
    }
    used.add(short);
    forward.set(original, short);
    reverse.set(short, original);
  }

  return { forward, reverse };
}

// ── shortenCallId ────────────────────────────────────────────────────────────────────────────
/*
 * Deterministic hash-suffix based shortening of a tool_call id. No lookup table is needed
 * (unlike buildToolNameMap) because the same pure function, applied to the same input id, always
 * produces the same output on both the request and response directions — that symmetry alone
 * is what correlation depends on (§8).
 */
function shortenCallId(id, maxLen = 40) {
  const s = String(id == null ? '' : id);
  if (s.length <= maxLen) return s;
  const hash = crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
  const suffix = `_${hash}`;
  const base = s.slice(0, Math.max(0, maxLen - suffix.length));
  return `${base}${suffix}`;
}

// ── sanitizeToolId ───────────────────────────────────────────────────────────────────────────
/*
 * Strips characters outside a conservative provider-safe id charset ([A-Za-z0-9_-]), collapsing
 * anything else. Pure, deterministic — never touches I/O.
 */
function sanitizeToolId(id) {
  const s = String(id == null ? '' : id);
  return s.replace(/[^A-Za-z0-9_-]/g, '_');
}

module.exports = {
  buildToolNameMap,
  shortenCallId,
  sanitizeToolId,
  mcpLeafName,
};
