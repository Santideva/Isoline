// src/utils/fingerprint.js
//
// Deterministic fingerprinting for cache-invalidation checks — replaces
// ad hoc `JSON.stringify(x) !== cached` comparisons used elsewhere in
// this codebase (e.g. GLSLEvaluator._computeEmbedFrameField). Those were
// individually correct for their narrow inputs, but JSON.stringify is not
// a safe GENERAL-purpose fingerprint: it does not sort object keys, can't
// canonicalize Map/Set at all, and silently drops values in ways that can
// mask a genuine change.
//
// ── CONTRACT — read before using this for anything beyond cache checks ──
// canonicalStringify/fingerprint answer exactly one question: "has the
// state relevant to a computation changed since last time?" They are NOT
// a general-purpose canonical serializer, and NOT an identity or
// integrity mechanism. A region's real, persistent identity is its own
// `region.id` — the fingerprint only gates recomputation. Concretely,
// this means the following are KNOWN, DELIBERATE lossy behaviors, safe
// for cache invalidation, unsafe for anything that needs to actually
// distinguish the underlying values:
//   - Functions serialize by NAME ONLY (`[fn:foo]`). Two different
//     functions sharing a name fingerprint IDENTICALLY. Fine as long as
//     functions never carry the meaningful state a fingerprint needs to
//     detect — if a future dependency snapshot needs to distinguish two
//     same-named functions, this must change first, not be worked around
//     at the call site.
//   - Circular references collapse to the literal string `[circular]`,
//     indistinguishable from any other circular structure at that
//     position. Do not feed genuinely self-referential dependency data
//     through this expecting cycle-shape to be preserved.
//   - Numbers: NaN/±Infinity are given explicit string forms; everything
//     else uses plain `String(v)`, which means `-0` and `0` currently
//     fingerprint IDENTICALLY (JS's own `String(-0) === "0"`). This is an
//     implicit, untested policy, not a considered decision — revisit it
//     explicitly before relying on this for any computation where signed
//     zero is semantically meaningful.
// If any of the above ever needs to be load-bearing rather than
// incidental, extend this contract deliberately (e.g. a registry-based
// function identity, an explicit cycle-path encoding, a signed-zero
// flag) — don't silently start depending on the current shortcuts.

/**
 * Recursively stringify a value with object keys sorted, so two
 * structurally-identical values always produce identical output
 * regardless of construction order.
 */
export function canonicalStringify(value) {
  const seen = new WeakSet();

  const stringify = (v) => {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    const t = typeof v;

    if (t === 'number') {
      if (Number.isNaN(v)) return 'NaN';
      if (v === Infinity) return 'Infinity';
      if (v === -Infinity) return '-Infinity';
      // NOTE: String(-0) === "0" in JS — -0 and 0 fingerprint identically
      // here. See file-header contract before relying on this distinction.
      return String(v);
    }
    if (t === 'string')  return JSON.stringify(v);
    if (t === 'boolean') return String(v);
    // NOTE: name-only representation — see file-header contract. Two
    // distinct functions sharing a name are indistinguishable here.
    if (t === 'function') return `[fn:${v.name || 'anonymous'}]`;

    if (Array.isArray(v)) {
      return `[${v.map(stringify).join(',')}]`;
    }
    if (v instanceof Map) {
      const entries = [...v.entries()]
        .map(([k, val]) => [stringify(k), stringify(val)])
        .sort((a, b) => (a[0] > b[0] ? 1 : a[0] < b[0] ? -1 : 0));
      return `Map{${entries.map(([k, val]) => `${k}:${val}`).join(',')}}`;
    }
    if (v instanceof Set) {
      const items = [...v.values()].map(stringify).sort();
      return `Set{${items.join(',')}}`;
    }
    if (ArrayBuffer.isView(v)) {
      return `TypedArray[${Array.from(v).join(',')}]`;
    }
    if (t === 'object') {
      // NOTE: collapses to a fixed literal — see file-header contract.
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      const keys = Object.keys(v).sort();
      const body = keys.map(k => `${JSON.stringify(k)}:${stringify(v[k])}`).join(',');
      seen.delete(v);
      return `{${body}}`;
    }
    return String(v);
  };

  return stringify(value);
}

// FNV-1a 32-bit — fast, deterministic, dependency-free, deliberately
// NON-CRYPTOGRAPHIC. This is an internal invalidation signal, not an
// integrity or identity mechanism — collisions are theoretically
// possible and acceptable here; a region's real persistent identity is
// `region.id`, never this hash. SubtleCrypto's hashes are async and
// cannot be used in a synchronous cache-check path, which is a hard
// requirement for every current call site.
function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Stable fingerprint for any JSON-shaped-plus-(Map/Set/TypedArray) value.
 * Two calls with structurally-equal input — any key order, any
 * construction order — always produce the same output. See the
 * file-header CONTRACT before using this for anything beyond
 * cache-invalidation checks.
 */
export function fingerprint(value) {
  return fnv1a(canonicalStringify(value));
}