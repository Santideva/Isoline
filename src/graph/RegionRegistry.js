// src/graph/RegionRegistry.js
//
// Gives each surface region (a paint mask, an embed's anchor/frame field,
// eventually a symmetry-tiling motif placement) its own persistent
// identity, fingerprint, and cache — instead of caching being scattered
// per-consumer (GLSLEvaluator._embedFrameCache keyed by embedNode id,
// SceneManager's singleton "_paintPreviewNodeId — the one region
// currently shown") with each consumer reinventing the same
// fingerprint-and-memoize pattern independently, and only ever tracking
// one region at a time.
//
// This is Tier 1 groundwork for HSEG's Geometry Node hierarchy (see the
// project roadmap) — a "Compiled Host with independent Region children"
// picture requires regions to be addressable, cacheable, and
// invalidatable independently of one another. This module does NOT
// replace node.mask or embedNode's existing per-instance caches yet —
// it's additive and adoptable incrementally.
//
// ── Definition / Dependencies / Derived ──────────────────────────────────
// Each region keeps these three conceptually and structurally separate:
//   definition   "what region is this?" — intrinsic, persistent identity.
//                Mutated ONLY via setDefinition().
//   dependencies "what does it depend upon?" — the most recent snapshot
//                of EXTERNAL state (host transform, relevant host params)
//                the current fingerprint was computed from. Stored for
//                inspection only — never itself part of `definition`.
//   derived      "what have we already computed from it?" — anchor,
//                local tangent frame, normal, principal curvatures,
//                confinement radius, frame field, etc. Entirely
//                reconstructible from definition + dependencies at any
//                time. NEVER promote something from here into
//                `definition` merely because it's convenient to cache.
//
// ── Overlap / composition — deliberately NOT implemented here ───────────
// This registry has no notion of how two overlapping regions combine.
// "Coverage via max, not sum" (avoiding artificial compounding of
// overlapping strokes) is a reasonable INITIAL rule for one semantic
// category — coverage — not a law of the registry. Future categories
// (selection, mask, influence, ownership, embedding domain) may need
// different composition rules entirely. When this lands, it should be a
// pluggable strategy keyed by semantic category and layered ON TOP of
// this file, not a method baked into RegionRegistry itself.

import { fingerprint } from '../utils/fingerprint.js';

let _regionIdCounter = 0;

export class SurfaceRegion {
  constructor({ hostNodeId, kind, definition }) {
    this.id = ++_regionIdCounter;
    this.hostNodeId = hostNodeId;
    this.kind = kind; // 'mask' | 'embedAnchor' | future kinds

    this.definition = definition;
    this._definitionFingerprint = definition !== undefined ? fingerprint(definition) : null;
    this.dependencies = null;
    this.derived = new Map();

    this._fingerprint = null;
    this.dependents = new Set(); // consumer node ids (bookkeeping only — see detach())
  }

  /**
   * The only sanctioned way to change a region's definition. IDEMPOTENT:
   * a call with a value that fingerprints identically to the current
   * definition is a no-op — derived state and the combined fingerprint
   * are left untouched. This matters because real call sites (e.g. an
   * evaluator re-deriving a region's definition on every generate() pass
   * from live slider values) call this unconditionally, every time,
   * whether or not anything actually moved; without idempotency that
   * would clear the cache on every single call and defeat it entirely.
   *
   * Only an ACTUAL change clears derived state — and does so
   * immediately, rather than waiting for the next getOrCompute() call's
   * fingerprint mismatch to notice — so a direct read of `region.derived`
   * right after a real change can never return stale data.
   *
   * @returns {boolean} true if the definition actually changed.
   */
  setDefinition(definition) {
    const nextFp = fingerprint(definition);
    this.definition = definition; // keep the reference current either way
    if (nextFp === this._definitionFingerprint) return false;

    this._definitionFingerprint = nextFp;
    this.derived.clear();
    this._fingerprint = null;
    return true;
  }
}

// ── Composition strategies (Step 4) ─────────────────────────────────────
// Pluggable, NOT baked into RegionRegistry itself — a composition
// strategy answers one question: given several regions' weights at the
// same query point, what's the combined weight? Different semantic
// categories reasonably want different answers, so this is a lookup
// table of pure functions a caller selects by category, not a method on
// SurfaceRegion or RegionRegistry. A new category registers its own rule
// here without touching either class.
export const COMPOSITION_STRATEGIES = {
  // Coverage-style regions (paint masks): MAX, not sum — two overlapping
  // strokes should read as "still just painted," not "twice as painted."
  // Mirrors the same intuition surfaceMask.js's own point-cloud blending
  // already applies WITHIN one stroke, extended across separate regions.
  coverage: (weights) => weights.reduce((max, w) => Math.max(max, w), 0),

  // Selection-style regions (e.g. "which of several named slots claims
  // this point"): first clear winner, not a blend — overlapping
  // selection regions should resolve to one answer, not an ambiguous
  // partial value.
  selection: (weights) => weights.find(w => w > 0.5) ?? 0,

  // Embedding-domain regions (an embedNode's own confinement footprint):
  // used SINGLY per consumer today (one embedNode targets exactly one
  // region — see NodeEvaluator/GLSLEvaluator's embedNode case), so
  // composing MULTIPLE regions in this category isn't a real question
  // yet. Falls back to the same MAX rule as coverage until a concrete
  // multi-region embedding case defines something more specific.
  embeddingDomain: (weights) => weights.reduce((max, w) => Math.max(max, w), 0),
};

/**
 * Combine several regions' weights at one query point using the strategy
 * registered for `category`. Unrecognized categories fall back to
 * 'coverage' (max) rather than throwing — composition is a refinement a
 * caller opts into, not a hard requirement every category must define.
 */
export function composeWeights(category, weights) {
  const strategy = COMPOSITION_STRATEGIES[category] || COMPOSITION_STRATEGIES.coverage;
  return strategy(weights);
}

export class RegionRegistry {
  constructor() {
    this._regions = new Map(); // regionId → SurfaceRegion
    this._byHost  = new Map(); // hostNodeId → Set<regionId>
  }

  // ── Lifecycle: create ──────────────────────────────────────────────────
  create(hostNodeId, kind, definition) {
    const region = new SurfaceRegion({ hostNodeId, kind, definition });
    this._regions.set(region.id, region);
    if (!this._byHost.has(hostNodeId)) this._byHost.set(hostNodeId, new Set());
    this._byHost.get(hostNodeId).add(region.id);
    return region;
  }

  getRegion(regionId) { return this._regions.get(regionId) || null; }

  regionsForHost(hostNodeId) {
    const ids = this._byHost.get(hostNodeId);
    if (!ids) return [];
    return [...ids].map(id => this._regions.get(id)).filter(Boolean);
  }

  // ── Lifecycle: attach / detach ─────────────────────────────────────────
  // A "dependent" is a consumer node (an embedNode reading this region, a
  // future tiling placement, etc). This is pure bookkeeping — it does NOT
  // touch NodeGraph edges; a caller that also needs to rewire the graph
  // does that separately, the same existing split NodeCanvas's own
  // node-delete handler already uses between removing edges and calling
  // graph.removeNode().
  attach(regionId, dependentNodeId) {
    this.getRegion(regionId)?.dependents.add(dependentNodeId);
  }

  detach(regionId, dependentNodeId) {
    this.getRegion(regionId)?.dependents.delete(dependentNodeId);
    // Deliberately does NOT auto-destroy when dependents reaches zero —
    // "paint a region now, wire a mapper into it later" is an existing,
    // valid, already-supported flow. A region with zero dependents is a
    // normal state, not an orphan.
  }

  // ── Lifecycle: invalidate ──────────────────────────────────────────────
  invalidate(regionId) {
    const region = this.getRegion(regionId);
    if (region) { region.derived.clear(); region._fingerprint = null; }
  }

  invalidateHost(hostNodeId) {
    this.regionsForHost(hostNodeId).forEach(r => this.invalidate(r.id));
  }

  // ── Lifecycle: destroy ──────────────────────────────────────────────────
  /**
   * Remove a region entirely. Returns the dependent node ids that were
   * still attached at destroy time — the registry does not decide their
   * fate (rewire? delete? warn the user?); that policy belongs to the
   * caller, exactly as NodeGraph.removeNode() requires its caller to have
   * already removed the node's edges rather than cascading that decision
   * internally.
   */
  destroy(regionId) {
    const region = this.getRegion(regionId);
    if (!region) return [];
    const dependents = [...region.dependents];

    this._regions.delete(regionId);
    const ids = this._byHost.get(region.hostNodeId);
    ids?.delete(regionId);
    if (ids && ids.size === 0) this._byHost.delete(region.hostNodeId);

    return dependents;
  }

  // ── Memoized per-region compute ─────────────────────────────────────────
  /**
   * @param regionId
   * @param cacheKey             which derived quantity ('frameField', ...)
   * @param dependencySnapshot   plain value describing everything
   *   EXTERNAL this computation depends on right now (host transform,
   *   relevant host params). NOT this region's own definition — that's
   *   already tracked on the region and folded into the fingerprint
   *   automatically below, so callers never need to include it manually.
   * @param computeFn
   */
  getOrCompute(regionId, cacheKey, dependencySnapshot, computeFn) {
    const region = this.getRegion(regionId);
    if (!region) return computeFn(); // no identity registered — uncached fallback

    const fp = fingerprint({ definition: region.definition, dependencySnapshot });
    if (region._fingerprint !== fp) {
      region.derived.clear();
      region._fingerprint = fp;
      region.dependencies = dependencySnapshot;
    }
    if (region.derived.has(cacheKey)) return region.derived.get(cacheKey);

    const value = computeFn();
    region.derived.set(cacheKey, value);
    return value;
  }
}