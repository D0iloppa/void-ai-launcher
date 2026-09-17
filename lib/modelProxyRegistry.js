'use strict';

/*
 * model-proxy Phase 2 — the catalog + model-name resolution registry.
 *
 * Spec: docs/model-proxy-adapter-design.md §3 (모델 이름 해석), §6 (카탈로그 소유권),
 * §8's cross-cutting effort ownership, §9's registry requirements for Phase 4 (advertisedRows).
 *
 * Adapters declare their catalogs as plain arrays of ModelEntry via a `models()` function
 * (§4 — no classes, no registration framework). This module takes those arrays (via
 * createRegistry({ adapters })), validates every entry at construction time (throw-loud,
 * never at request time — §6: "카탈로그에 있으면 반드시 쓸 수 있다"), and builds one
 * lowercase-keyed lookup index used by resolve().
 *
 * resolve() is binary by design (§3): it returns a Resolution or null. null means "not our
 * model" and the caller passes the request through to Anthropic untouched. This fail-safe
 * property is the single most important behavior here — see the design doc §7/§10-A.
 */

// ── effort scale (§3) — fixed, ordered, global. Parsing accepts all seven; each entry's
// `efforts` declares the subset it actually supports. ──────────────────────────────────────
const EFFORT_SCALE = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_RANK = new Map(EFFORT_SCALE.map((e, i) => [e, i]));

function isValidEffort(e) {
  return typeof e === 'string' && EFFORT_RANK.has(e);
}

// ── ModelEntry validation (§6) ───────────────────────────────────────────────────────────────
const REQUIRED_STRING_FIELDS = [
  'id',
  'adapterId',
  'providerModel',
  'displayName',
  'description',
  'behavesAs',
];

function assertModelEntry(entry, adapterId) {
  if (!entry || typeof entry !== 'object') {
    throw new Error(`[model-proxy-registry] adapter "${adapterId}" declared a non-object ModelEntry`);
  }
  for (const field of REQUIRED_STRING_FIELDS) {
    const v = entry[field];
    if (typeof v !== 'string' || v.trim() === '') {
      throw new Error(
        `[model-proxy-registry] adapter "${adapterId}" ModelEntry ${JSON.stringify(entry.id || entry)} ` +
        `is missing required non-empty string field "${field}"`
      );
    }
  }
  if (typeof entry.contextWindow !== 'number' || !Number.isFinite(entry.contextWindow)) {
    throw new Error(`[model-proxy-registry] ModelEntry "${entry.id}" missing numeric contextWindow`);
  }
  if (typeof entry.maxOutputTokens !== 'number' || !Number.isFinite(entry.maxOutputTokens)) {
    throw new Error(`[model-proxy-registry] ModelEntry "${entry.id}" missing numeric maxOutputTokens`);
  }
  if (typeof entry.supportsImages !== 'boolean') {
    throw new Error(`[model-proxy-registry] ModelEntry "${entry.id}" missing boolean supportsImages`);
  }
  const efforts = entry.efforts;
  if (!Array.isArray(efforts)) {
    throw new Error(`[model-proxy-registry] ModelEntry "${entry.id}" efforts must be an array (possibly empty)`);
  }
  for (const e of efforts) {
    if (!isValidEffort(e)) {
      throw new Error(
        `[model-proxy-registry] ModelEntry "${entry.id}" declares effort "${e}" outside the global scale ` +
        `(${EFFORT_SCALE.join(', ')})`
      );
    }
  }
  if (efforts.length === 0) {
    if (entry.defaultEffort !== '' && entry.defaultEffort !== undefined && entry.defaultEffort !== null) {
      throw new Error(`[model-proxy-registry] ModelEntry "${entry.id}" has no efforts but defaultEffort is not ''`);
    }
  } else if (!efforts.includes(entry.defaultEffort)) {
    throw new Error(
      `[model-proxy-registry] ModelEntry "${entry.id}" defaultEffort "${entry.defaultEffort}" is not in its own efforts list`
    );
  }
  if (entry.aliases !== undefined) {
    if (!Array.isArray(entry.aliases) || entry.aliases.some((a) => typeof a !== 'string' || a.trim() === '')) {
      throw new Error(`[model-proxy-registry] ModelEntry "${entry.id}" aliases must be an array of non-empty strings`);
    }
  }
}

/*
 * Builds the validated, frozen lookup index from an array of adapters (§4 shape:
 * { id, models(), run }). Declaration order across adapters (and within each adapter's
 * models() array) is preserved as advertising order (§6: "카탈로그 선언 순서가 광고 순서").
 */
function createRegistry({ adapters = [] } = {}) {
  const index = new Map(); // lowercase key (id or alias) -> { entry, adapter }
  const entries = []; // in declaration order, each { entry, adapter }
  const seenKeys = new Set(); // lowercase, across ids AND aliases — global uniqueness (§6)

  function claimKey(key, entry, adapterId) {
    const lower = key.toLowerCase();
    if (seenKeys.has(lower)) {
      throw new Error(
        `[model-proxy-registry] duplicate id/alias "${key}" (adapter "${adapterId}", model "${entry.id}") — ` +
        `ids and aliases must be globally unique across all adapters`
      );
    }
    seenKeys.add(lower);
    return lower;
  }

  for (const adapter of adapters) {
    if (!adapter || typeof adapter.id !== 'string' || typeof adapter.models !== 'function') {
      throw new Error('[model-proxy-registry] adapter must be a { id, models(), run } object');
    }
    const declared = adapter.models();
    if (!Array.isArray(declared)) {
      throw new Error(`[model-proxy-registry] adapter "${adapter.id}" models() must return an array`);
    }
    for (const entry of declared) {
      assertModelEntry(entry, adapter.id);
      if (entry.adapterId !== adapter.id) {
        throw new Error(
          `[model-proxy-registry] ModelEntry "${entry.id}" declares adapterId "${entry.adapterId}" ` +
          `but was returned by adapter "${adapter.id}"`
        );
      }
      const idKey = claimKey(entry.id, entry, adapter.id);
      index.set(idKey, { entry, adapter });
      for (const alias of entry.aliases || []) {
        const aliasKey = claimKey(alias, entry, adapter.id);
        index.set(aliasKey, { entry, adapter });
      }
      entries.push({ entry, adapter });
    }
  }

  const adapterIds = new Set(adapters.map((a) => a.id));

  return Object.freeze({
    index,
    entries,
    adapterIds,
    adapters,
  });
}

// ── §3's effortFromBody — the one common function every entry point uses ───────────────────
function bucketFromBudgetTokens(budgetTokens) {
  if (budgetTokens <= 4096) return 'low';
  if (budgetTokens <= 16384) return 'medium';
  if (budgetTokens <= 32768) return 'high';
  return 'xhigh';
}

function effortFromBody(body) {
  if (!body || typeof body !== 'object') return '';
  const outputEffort = body.output_config && body.output_config.effort;
  if (typeof outputEffort === 'string' && outputEffort) return outputEffort;

  const thinking = body.thinking;
  if (thinking && typeof thinking === 'object') {
    if (thinking.type === 'auto' || thinking.type === 'adaptive') return EFFORT_SCALE[EFFORT_SCALE.length - 1];
    if (thinking.type === 'disabled') return EFFORT_SCALE[0];
    if (thinking.type === 'enabled' && typeof thinking.budget_tokens === 'number') {
      return bucketFromBudgetTokens(thinking.budget_tokens);
    }
  }
  return '';
}

// ── §3's clampEffort — clamps INTO RANGE, never falls back to defaultEffort just because the
// request undershoots the supported range ───────────────────────────────────────────────────
//
// Two distinct "no match" cases, and only one of them means "use the default":
//   - `requested` is absent/unrecognized (not on the global EFFORT_SCALE at all) -> defaultEffort
//     is the only sane fallback, since there's no rank to clamp.
//   - `requested` IS a valid effort, but ranks below every value the model supports (e.g. `low`
//     is the model's floor and the request said `minimal`/`none`) -> clamp to the LOWEST
//     supported value, not defaultEffort. Effort maps to tokens/cost/latency: a request for LESS
//     must never silently become MORE than the lowest the model can actually do. defaultEffort
//     can legitimately be higher than the model's lowest supported value (it's the "no opinion"
//     default, not the floor), so falling back to it here would raise an explicitly-lower request
//     — the opposite of what "clamp downward" means.
function clampEffort(requested, efforts, defaultEffort) {
  if (!Array.isArray(efforts) || efforts.length === 0) return '';
  if (!isValidEffort(requested)) return defaultEffort;
  const requestedRank = EFFORT_RANK.get(requested);
  let best = null;
  let bestRank = -1;
  let lowest = null;
  let lowestRank = Infinity;
  for (const e of efforts) {
    const rank = EFFORT_RANK.get(e);
    if (rank <= requestedRank && rank > bestRank) {
      best = e;
      bestRank = rank;
    }
    if (rank < lowestRank) {
      lowest = e;
      lowestRank = rank;
    }
  }
  return best === null ? lowest : best;
}

const CONTEXT_SUFFIX_RE = /\[\d+m\]$/;

/*
 * resolve() — §3's deterministic parsing algorithm, followed IN THIS ORDER. Do not reorder.
 *
 *   1. lowercase + trim; empty -> null
 *   2. strip trailing [<digits>m] (keep original in Resolution.requested)
 *   3. strip a leading "<registered adapterId>/" prefix if present
 *   4. split on the LAST ':' into (name, effortRaw); look up name. If that lookup fails,
 *      try the whole string once more as a single key (future-proofing for ids containing
 *      ':'). No ':' at all -> (name, effortRaw) = (s, '').
 *   5. entry not found -> null ("not ours" -> Anthropic passthrough)
 *   6. effort := effortRaw || effortFromBody(body) || entry.defaultEffort, then clampEffort
 *      (efforts empty -> effort := '')
 *   7. return { entry, requested, effort }
 *
 * `requested` is the ORIGINAL string exactly as the client sent it (case, suffix, everything)
 * — it goes back into the response's `message.model` so the client sees its own spelling.
 */
function resolve(registry, requestedModel, body) {
  if (typeof requestedModel !== 'string') return null;
  const original = requestedModel;
  let s = requestedModel.trim().toLowerCase();
  if (s === '') return null;

  // step 2: strip [<n>m] context-window suffix (generalized beyond [1m]/[2m] — §3)
  s = s.replace(CONTEXT_SUFFIX_RE, '');

  // step 3: strip "<adapterId>/" prefix if adapterId is registered. Advertised rows never
  // carry this prefix (§9) — it is accepted on lookup only, never advertised.
  for (const adapterId of registry.adapterIds) {
    const prefix = `${adapterId.toLowerCase()}/`;
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length);
      break;
    }
  }

  // step 4: colon effort form, with fallback to whole-string lookup
  let name = s;
  let effortRaw = '';
  const colonIdx = s.lastIndexOf(':');
  let found = null;
  if (colonIdx !== -1) {
    const candidateName = s.slice(0, colonIdx);
    const candidateEffort = s.slice(colonIdx + 1);
    if (registry.index.has(candidateName)) {
      name = candidateName;
      effortRaw = candidateEffort;
      found = registry.index.get(candidateName);
    } else if (registry.index.has(s)) {
      // whole string as a single key (id itself contains ':')
      name = s;
      effortRaw = '';
      found = registry.index.get(s);
    }
  } else {
    found = registry.index.get(s) || null;
  }

  if (!found) return null; // step 5 — the fail-safe. Not our model -> passthrough.

  const { entry } = found;

  // step 6: effort resolution — the ONE place effort is computed (§3).
  let effort = effortRaw || effortFromBody(body) || entry.defaultEffort;
  effort = clampEffort(effort, entry.efforts, entry.defaultEffort);

  return { entry, requested: original, effort };
}

// ── §9 — advertisedRows(): derives both Phase 4 picker row shapes from the same ModelEntry
// fields, plus optional effort-variant rows (default OFF). ─────────────────────────────────
function advertisedRows(registry, { includeEffortVariants = false } = {}) {
  const rows = [];
  for (const { entry } of registry.entries) {
    rows.push({
      id: entry.id,
      displayName: entry.displayName,
      description: entry.description,
      behavesAs: entry.behavesAs,
      contextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
    });

    if (includeEffortVariants && Array.isArray(entry.efforts)) {
      for (const effort of entry.efforts) {
        if (effort === entry.defaultEffort) continue; // default effort is redundant with the base row
        rows.push({
          id: `${entry.id}:${effort}`,
          displayName: `${entry.displayName} · ${effort}`,
          description: entry.description,
          behavesAs: entry.behavesAs,
          contextWindow: entry.contextWindow,
          maxOutputTokens: entry.maxOutputTokens,
        });
      }
    }
  }
  return rows;
}

module.exports = {
  EFFORT_SCALE,
  createRegistry,
  resolve,
  effortFromBody,
  clampEffort,
  advertisedRows,
};
