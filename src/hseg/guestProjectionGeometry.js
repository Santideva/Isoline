// src/hseg/guestProjectionGeometry.js
//
// HSEG (GeometryNode) reconstruction of embedNode's GUEST-PROJECTION path
// — scoped to the ANCHOR-BASED case only (no host mask, no tiling fold;
// see the module-level scope note at the bottom). This is the first real
// use of GeometryNode's `mapper` slot for something other than identity:
// the guest child genuinely needs to be evaluated in a DIFFERENT
// (frame-relative, curvature-following) coordinate space than its host.
//
// ── Why the context box now carries the ORIGINAL point too ──────────────
// GeometryNode's child.geometry(mappedPoint) only ever receives the
// MAPPED point as its argument (see GeometryNode.js's own recursion:
// `child.mapper(point)` then `evaluateGeometryNode(child, mappedPoint)`).
// But computing `embedded = combine(dHost, dGuest, seam)` needs dHost at
// the ORIGINAL (host-space) point — information the plain point=>number
// child contract does not carry through the recursion. The mapper itself
// does NOT need this trick (it receives the original point directly, as
// the parent's own argument), only the combine step does. Same
// single-threaded/fully-synchronous safety argument as
// strokeReliefGeometry.js's context box, extended by one field.
//
// ── Status: EQUIVALENCE-PROVEN, NOT YET MIGRATED ─────────────────────────
// This file exists to be checked against buildReferenceGuestProjection in
// equivalenceHarness.js. NodeEvaluator.js's real guest-projection branch
// is UNTOUCHED and continues running its original inline implementation —
// migration is a separate, later step, per the roadmap's own gate.

import { createGeometryNode, evaluateGeometryNode } from './GeometryNode.js';
import { buildAdaptiveFrameField, evaluateBlendedFrame, defaultFrameBandwidth } from '../utils/frameField.js';
import { weightedRUnion, weightedRDifference } from '../utils/SDFBlending.js';

function _clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function _smoothstep01(t) { const c = _clamp01(t); return c * c * (3 - 2 * c); }

/**
 * Deep, plain-data snapshot of a frame array — new objects, ONLY numeric
 * primitives, no live references back to the closure-local `frames`
 * array `buildAnchorEmbedRegion` computed. Required for
 * HSEGCompiler.normalize()'s IR to be self-sufficient: without this, the
 * embedding mapper's `parameters.frames` would alias the SAME array
 * object the region's own test()/mapper closures read from, and any
 * future mutation of that array (there is none today, but nothing
 * guarantees that invariant elsewhere) would silently change already-
 * normalized IR out from under a caller holding it. Array order is
 * preserved exactly (buildAdaptiveFrameField's own order — primary frame
 * first, then Vogel-layout, then anisotropy-sorted — is itself
 * deterministic given deterministic host sampling), which matters
 * because HSEGCompiler.fingerprint() treats array order as semantic.
 */
function _snapshotFrames(frames) {
  return frames.map(f => ({
    c0: { x: f.c0.x, y: f.c0.y, z: f.c0.z },
    T:  { x: f.T.x,  y: f.T.y,  z: f.T.z  },
    B:  { x: f.B.x,  y: f.B.y,  z: f.B.z  },
    N:  { x: f.N.x,  y: f.N.y,  z: f.N.z  },
    Sxx: f.Sxx, Sxy: f.Sxy, Syy: f.Syy,
  }));
}

/**
 * Region-ONLY construction — builds the frames/bandwidth/kernel-support
 * test/bounds() for an anchor-based embed WITHOUT requiring a guestSDF at
 * all. This is the extraction that removes the technical coupling that
 * previously forced any caller wanting only a region's BOUNDS (e.g. GLSL
 * codegen, via HSEGCompiler.deriveRegionBounds) to also supply a guest
 * closure it never actually needed — bounds derivation depends only on
 * the HOST's shape (via frames/bandwidth), never on the guest geometry
 * being embedded into it.
 *
 * buildAnchorEmbedChildAndRegion (below) calls this internally and then
 * builds combineNode (which DOES genuinely need guestSDF) on top of the
 * SAME region object — so there is exactly one place frames/bandwidth/
 * the kernel-support test/bounds are computed, not a second copy.
 *
 * @param {Function} hostSDF   (point, callStack, time) => number, the RAW
 *   host function (not yet bound to callContext) — bound internally here.
 * @param {{x,y,z}} anchor
 * @param {object} params  { operation, regionSize, depth, edgeSoftness, seamSmoothness }
 * @param {{cs, t}} callContext  OWNED BY THE CALLER — only `cs`/`t` are
 *   read here (region.test() needs no `originalPoint`, unlike combineNode).
 * @param {object|null} [precomputed]  optional {frames, bandwidth} override.
 * @param {object|null} [sourceDescriptor]  optional { hostNodeId }.
 * @returns {{region: object, frames: Array, bandwidth: number}}
 *   `frames`/`bandwidth` are also returned (not just embedded in the
 *   closure) so buildAnchorEmbedChildAndRegion can reuse them directly
 *   when building the mapper, rather than recomputing.
 */
export function buildAnchorEmbedRegion(hostSDF, anchor, params, callContext, precomputed = null, sourceDescriptor = null) {
  const { operation = 'emboss', regionSize = 1.0, depth = 0.3, edgeSoftness = 0.25, seamSmoothness = 0 } = params;
  const rs = regionSize;
  // sourceDescriptor: OPTIONAL, purely descriptive — identifies WHICH
  // upstream node this region's frames/bandwidth were sampled from. That
  // host's shape can change via ITS OWN runtime params (e.g. a radius
  // slider) with no edit to this construction — an EXTERNAL DEPENDENCY
  // per the HSEG Compilation & Materialization scope doc, Section 5, not
  // a structural parameter of this region. { hostNodeId } — null when the
  // caller doesn't supply one.

  const hostAdapter = (p) => hostSDF(p, callContext.cs, callContext.t);

  const frames = precomputed?.frames ?? buildAdaptiveFrameField(hostAdapter, anchor, rs);
  const bandwidth = precomputed?.bandwidth ?? defaultFrameBandwidth(rs, frames.length);

  const FALLOFF_FRACTION = _clamp01(edgeSoftness) > 0.9 ? 0.9 : _clamp01(edgeSoftness);
  const innerR = rs * (1 - FALLOFF_FRACTION);
  const innerD = depth * (1 - FALLOFF_FRACTION);

  // EXACT compact-support pre-check, derived from the Wendland-C2 kernel
  // evaluateBlendedFrame itself uses — NOT a guessed safety margin.
  // Measured directly (see the diagnostic session that produced this fix):
  // wendlandC2(x) is EXACTLY 0 for normalized distance x >= 1, i.e. once a
  // query point is farther than `bandwidth` from EVERY SINGLE frame
  // center, every frame's raw weight is exactly zero and the
  // partition-of-unity blend divides 0/0. evaluateBlendedFrame's fallback
  // in that regime produces a degenerate result — localX/localY collapse
  // to exactly 0 while localZ continues to report a plausible-looking but
  // meaningless value (confirmed empirically: this is what produced the
  // antipodal false-positive on a symmetric host, where the degenerate
  // localX=localY=0 coincidentally satisfied tangentialR<rs).
  //
  // A point within `bandwidth` of AT LEAST ONE frame center has genuine
  // kernel support and a meaningful blend; a point farther than
  // `bandwidth` from ALL frame centers is GUARANTEED, by the kernel's own
  // compact-support property (not a heuristic), to be in that undefined
  // regime. This replaces an earlier, unprincipled "5x the (rs,depth)
  // diagonal" guess that was found (by counterexample) to sometimes clip
  // legitimate points near the true region edge.
  const bandwidthSq = bandwidth * bandwidth;
  const isWithinKernelSupport = (p) => {
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i].c0;
      const dx = p.x - f.x, dy = p.y - f.y, dz = p.z - f.z;
      if (dx*dx + dy*dy + dz*dz < bandwidthSq) return true;
    }
    return false;
  };

  /**
   * Conservative finite enclosure — see this file's own isWithinKernelSupport
   * derivation above: test() is UNCONDITIONALLY gated inactive for any point
   * farther than `bandwidth` from EVERY frame center, per wendlandC2's exact
   * compact-support property (not a heuristic margin). The union of
   * bandwidth-radius spheres around each frame's c0 is therefore a PROVEN
   * conservative box — every point test() could ever mark active lies
   * inside it, though the true active region (further restricted by rs/depth
   * within that support) is generally smaller. Per the strict contract this
   * exists under: this is NOT the visually occupied area, NOT a sampled
   * approximation, and NOT specific to today's parameter values — it holds
   * for any point this region.test() could be called with, given the frames
   * this region was actually constructed with. Correct only for THIS
   * constructed region object (frames/bandwidth are fixed at construction
   * from the host's shape at that time), same "as of construction" scope
   * every other region.bounds() in this codebase already has.
   */
  const _boundsBox = (() => {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    frames.forEach(f => {
      minX = Math.min(minX, f.c0.x - bandwidth); maxX = Math.max(maxX, f.c0.x + bandwidth);
      minY = Math.min(minY, f.c0.y - bandwidth); maxY = Math.max(maxY, f.c0.y + bandwidth);
      minZ = Math.min(minZ, f.c0.z - bandwidth); maxZ = Math.max(maxZ, f.c0.z + bandwidth);
    });
    return { minX, minY, minZ, maxX, maxY, maxZ };
  })();

  const region = {
    kind: 'guestProjectionEquivalence',
    bounds() { return { ..._boundsBox }; },
    // Structural/runtime parameters — values the CALLER declared for THIS
    // construction, echoed for HSEGCompiler.normalize(). bandwidth/
    // frameCount are deliberately EXCLUDED — both are derived by SAMPLING
    // the host's CURRENT shape (buildAdaptiveFrameField), which can
    // change via the host node's own runtime params independent of this
    // construction. That's an external dependency (see `source` below),
    // not a structural fact of this region — ownership/mutation
    // semantics decide the category, not whether the value is a plain
    // number.
    parameters: { anchor, regionSize: rs, depth, edgeSoftness, seamSmoothness, operation },
    // Explicit external-dependency marker. hostNodeId is null when
    // unresolved, never fabricated. analyze() resolves/captures this
    // dependency's CURRENT state (e.g. into a materialization
    // fingerprint) later — normalize() only records that it exists.
    source: { type: 'upstreamNode', hostNodeId: sourceDescriptor?.hostNodeId ?? null },
    test(p) {
      if (!isWithinKernelSupport(p)) return { active: false, weight: 0 };

      const dHost = hostAdapter(p);
      const blended = evaluateBlendedFrame(frames, p, bandwidth);
      // Explicit degeneracy check — see frameField.js's evaluateBlendedFrame
      // for why this must never be skipped: a `valid:false` result's
      // localX/localY are NOT meaningful and must never be compared
      // against rs, however small they look.
      if (!blended.valid) return { active: false, weight: 0 };
      const { localX, localY } = blended;
      const tangentialR = Math.sqrt(localX * localX + localY * localY);
      const absDHost = Math.abs(dHost);
      if (tangentialR >= rs || absDHost >= depth) return { active: false, weight: 0 };

      let wT = 1;
      if (tangentialR > innerR) {
        const x = (tangentialR - innerR) / Math.max(rs - innerR, 1e-9);
        wT = 1 - _smoothstep01(x);
      }
      let wD = 1;
      if (absDHost > innerD) {
        const x = (absDHost - innerD) / Math.max(depth - innerD, 1e-9);
        wD = 1 - _smoothstep01(x);
      }
      return { active: true, weight: wT * wD };
    },
  };

  return { region, frames, bandwidth };
}

/**
 * Build ONE sibling's {node, region} pair for an anchor-based guest
 * embedding — the reusable core of buildGuestProjectionGeometryNode
 * below, extracted so multiGuestEmbedGeometry.js can compose SEVERAL of
 * these as TRUE independent siblings on one shared host, all reading the
 * SAME callContext (owned by the caller, never created here) so every
 * sibling's region test sees the same originalPoint/cs/t for one
 * evaluation pass.
 *
 * THIN WRAPPER around buildAnchorEmbedRegion (above) for the region, plus
 * combineNode construction (which DOES genuinely need guestSDF, unlike
 * the region itself). Pure extraction — behavior byte-identical to
 * before this refactor; re-verified against equivalenceHarness.js's
 * existing 9/9 anchor-based proof, since this IS the function that proof
 * exercises.
 *
 * @param {Function} hostSDF   (point, callStack, time) => number, the RAW
 *   host function (not yet bound to callContext) — bound internally here.
 * @param {Function} guestSDF  same shape.
 * @param {{x,y,z}} anchor
 * @param {object} params  { operation, regionSize, depth, edgeSoftness, seamSmoothness }
 * @param {{originalPoint, cs, t}} callContext  OWNED BY THE CALLER — this
 *   function only reads it, never creates or mutates it.
 * @param {object|null} [precomputed]  optional {frames, bandwidth} override.
 * @param {object|null} [sourceDescriptor]  optional { hostNodeId }.
 * @returns {{node: object, region: object}}
 */
export function buildAnchorEmbedChildAndRegion(hostSDF, guestSDF, anchor, params, callContext, precomputed = null, sourceDescriptor = null) {
  const { operation = 'emboss', seamSmoothness = 0 } = params;

  const { region, frames, bandwidth } = buildAnchorEmbedRegion(hostSDF, anchor, params, callContext, precomputed, sourceDescriptor);

  const hostAdapter = (p) => hostSDF(p, callContext.cs, callContext.t);
  const guestAdapter = (p) => guestSDF(p, callContext.cs, callContext.t);

  const mapper = (p) => {
    // Safe to skip a validity check here: mapper is only ever invoked by
    // GeometryNode's recursion AFTER region.test() has already returned
    // active:true for this same point (see GeometryNode.js's evaluation
    // order), which — per that check — only happens when
    // evaluateBlendedFrame already reported valid:true for it.
    const { localX, localY, localZ } = evaluateBlendedFrame(frames, p, bandwidth);
    return { x: localX, y: localY, z: localZ };
  };

  const domainBox = region.bounds(); // SAME box region.bounds() returns — single source of this fact.

  const combineNode = createGeometryNode({
    mapper,
    geometry(mappedPoint) {
      const dHost = hostAdapter(callContext.originalPoint);
      const dGuest = guestAdapter(mappedPoint);
      return operation === 'engrave'
        ? weightedRDifference(dHost, dGuest, seamSmoothness)
        : weightedRUnion(dHost, dGuest, seamSmoothness);
    },
    // Tags this mapper as 'embedding' for HSEGCompiler.analyzeCSE (its
    // established field-read/write contract, from GeometryMapper.js) AND
    // HSEGCompiler.analyzeBounds' embedding capability. `domain` is the
    // SAME box region.bounds() already returns — not a new derivation,
    // the identical proven fact (mapper() is never evaluated outside
    // isWithinKernelSupport, by the SAME wendlandC2 compact-support
    // property) restated in the one additional place the bounds
    // capability needs to see it to let an already-known incoming bound
    // survive through this mapper. See HSEGCompiler.js's
    // _applyMapperBoundsPolicy for exactly what this domain does and does
    // not license the compiler to conclude.
    //
    // frames/bandwidth ADDED here (previously only `domain`): the
    // step-2-precursor that makes the embedding mapper's IR
    // self-sufficient for a future GLSL emitter — the per-frame anchor/
    // tangent-basis/curvature data the multi-frame Wendland blend and
    // sag correction actually need, as real inspectable {kind,parameters}
    // content, not values closed over in local JS variables. Snapshotted
    // via _snapshotFrames (plain data, no live references) — see that
    // function's own comment. This is a genuine STRUCTURAL semantic
    // input now: HSEGCompiler.fingerprint() will include it, meaning two
    // constructions with the same anchor/regionSize but different sampled
    // host geometry now correctly fingerprint differently — deliberate,
    // not an oversight (a sampled frame field is a materialized
    // structural snapshot of this construction, not a live reference to
    // the host that generated it; treating it as an external dependency
    // instead is a possible FUTURE architectural change, not decided now).
    semantic: {
      mapper: { kind: 'embedding', parameters: { domain: domainBox, frames: _snapshotFrames(frames), bandwidth } },
      // Tags the combine step itself — 'embedCombine' — as real
      // structural content instead of leaving it opaque. This is what
      // lets a downstream reader (e.g. GLSLEvaluator's IR-sourced
      // construction assembly) recover operation/seamSmoothness from the
      // IR rather than needing separate access to this closure's own
      // captured variables.
      geometry: { kind: 'embedCombine', parameters: { operation, seamSmoothness } },
    },
  });

  return { node: combineNode, region };
}

/**
 * Single-guest, single-anchor embed evaluator — a thin wrapper around
 * buildAnchorEmbedChildAndRegion above. Behaviorally IDENTICAL to before
 * this extraction (same callContext ownership pattern, same root
 * construction) — this is what equivalenceHarness.js's 9/9 proof exercises.
 */
export function buildGuestProjectionGeometryNode(hostSDF, guestSDF, anchor, params, precomputed = null) {
  const callContext = { originalPoint: { x: 0, y: 0, z: 0 }, cs: [], t: 0 };
  const hostAdapter = (p) => hostSDF(p, callContext.cs, callContext.t);
  const { node: combineNode, region } = buildAnchorEmbedChildAndRegion(hostSDF, guestSDF, anchor, params, callContext, precomputed);

  const root = createGeometryNode({
    geometry: hostAdapter,
    children: [{ node: combineNode, region }],
    // See HSEGCompiler.js's GEOMETRY_AVAILABLE_ORDER comment on
    // 'numericSDF' — an honest, narrow claim: hostAdapter is a valid,
    // callable SDF, therefore numerically differentiable to J2. NOT a
    // claim about the host's specific analytic shape.
    semantic: { geometry: { kind: 'numericSDF', parameters: {} } },
  });

  return (point, callStack = [], time = 0) => {
    callContext.originalPoint = point;
    callContext.cs = callStack;
    callContext.t = time;
    return evaluateGeometryNode(root, point);
  };
}

// ── Scope note ────────────────────────────────────────────────────────────
// Deliberately excludes two real variants of the guest-projection path,
// matching the same "narrowest correct slice first" discipline the
// stroke-relief migration followed:
//   1. Host-mask weight override (`if (useMask && hostMask.mode !==
//      'curvatureFlood') w = evaluateMaskAt(hostMask, p)`) — a mask-driven
//      embedding uses deriveEmbedFramesFromMask instead of
//      buildAdaptiveFrameField for its frames, a genuinely different frame
//      SOURCE, not just a different weight rule.
//   2. tilingFoldForEmbed (per-cell folding when the host is a tilingNode).
// Neither is proven equivalent yet — treat them as separate, future
// equivalence targets, not silently covered by this pass.