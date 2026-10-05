// src/hseg/multiGuestEmbedGeometry.js
//
// TRUE SIBLING embedding — several guest shapes embedded onto ONE host,
// each gated and blended independently against the SAME original host
// value, never a chained pseudo-host. This is the concrete difference
// from chaining embedNode -> embedNode: in a chain, the second embed's
// region test reads the FIRST embed's already-combined output as its
// "host," so overlapping regions gate against a surface already deformed
// by the first mark. Here, every sibling's hostAdapter reads the raw,
// undecorated host — matching HSEG's own children:[{node,region}] design
// (GeometryNode.js), already proven for exactly this shape (see
// GeometryNode Core's own Cube -> [Logo, ScrewHole] test).
//
// Builds directly on the already-migrated, already-proven single-guest
// implementations — buildAnchorEmbedChildAndRegion /
// buildMaskEmbedChildAndRegion — reusing their math verbatim rather than
// reimplementing it a third time.

import { createGeometryNode, evaluateGeometryNode } from './GeometryNode.js';
import { buildAnchorEmbedChildAndRegion } from './guestProjectionGeometry.js';
import { buildMaskEmbedChildAndRegion } from './maskGuestProjectionGeometry.js';

/**
 * @typedef {object} EmbedSiblingSpec
 * @property {Function} guestSDF   (point, callStack, time) => number
 * @property {'anchor'|'mask'} [mode='anchor']
 * @property {{x,y,z}} [anchor]        Required when mode==='anchor'.
 * @property {object} [mask]           Required when mode==='mask'.
 * @property {object|null} [hostTransform]  Only consulted when mode==='mask'.
 * @property {object} [params]  { operation, regionSize, depth, edgeSoftness, seamSmoothness }
 * @property {object|null} [precomputed]  Optional {frames,bandwidth,rs,maskFootprintRadius} cache override.
 */

/**
 * Build a TRUE-SIBLING multi-guest embed evaluator.
 *
 * @param {Function} hostSDF   (point, callStack, time) => number — the
 *   ONE, pristine host every sibling is independently gated against.
 * @param {EmbedSiblingSpec[]} siblingSpecs   Evaluated in ARRAY ORDER —
 *   matches GeometryNode's own established left-to-right fold convention
 *   (see GeometryNode.js's own module header on sibling ordering). Two
 *   overlapping siblings' fold order therefore matters, exactly as it
 *   would for any left-fold union chain.
 * @param {object} [options]
 * @param {number} [options.maxDepth=8]  Passed straight through to
 *   createGeometryNode — this IS GeometryNode Core's own, already-tested
 *   depth ceiling (see GeometryNode Core's "Explicit maxDepth" tests),
 *   now exposed as a user-facing control on this construct. NOTE: this
 *   limits recursion WITHIN this one HSEG tree (siblings are leaf
 *   combine-nodes with no children of their own, so maxDepth=0 disables
 *   ALL siblings and maxDepth>=1 permits normal evaluation — there is
 *   no deeper recursion to limit unless a sibling's OWN guestSDF is
 *   itself the evaluator function of another buildMultiGuestEmbedGeometryNode
 *   call, composed via plain function composition per HSEG Core's own
 *   proven pattern — see this file's module header for why that composed
 *   case has an INDEPENDENT maxDepth, not a shared global counter).
 * @returns {Function} (point, callStack=[], time=0) => number
 */
/**
 * Build just the {node, region} pair ARRAY for a set of guest siblings —
 * WITHOUT wrapping them in a root of their own. Extracted so a caller
 * (NodeEvaluator.js's tiling-host embedNode branch) can attach these
 * pairs as children of some OTHER node — a periodicFold-wrapped host, in
 * particular — instead of only ever getting them inside a flat,
 * standalone tree. The shared `callContext` is owned by the CALLER
 * (never created here), so a caller building a taller tree (e.g.
 * periodicFold wrapping) can synchronize originalPoint/cs/t across every
 * level consistently.
 *
 * @param {Function} hostSDF   (point, callStack, time) => number — passed
 *   straight through to each sibling builder, which reads callContext.cs/t
 *   via its own internal hostAdapter. NOT necessarily the same as
 *   whatever "host" the caller's own outer node uses for its OWN geometry
 *   — the caller decides that independently.
 * @param {Array} siblingSpecs
 * @param {object} callContext  {originalPoint, cs, t} — caller-owned.
 * @returns {Array<{node,region}>}
 */
export function buildMultiGuestEmbedChildren(hostSDF, siblingSpecs, callContext) {
  if (!Array.isArray(siblingSpecs) || siblingSpecs.length === 0) {
    throw new Error('buildMultiGuestEmbedChildren: siblingSpecs must be a non-empty array.');
  }
  return siblingSpecs.map((spec, i) => {
    if (typeof spec.guestSDF !== 'function') {
      throw new Error(`buildMultiGuestEmbedChildren: siblingSpecs[${i}].guestSDF must be a function.`);
    }
    const params = spec.params ?? {};
    const sourceDescriptor = spec.sourceDescriptor ?? null;
    if (spec.mode === 'mask') {
      if (!spec.mask) throw new Error(`buildMultiGuestEmbedChildren: siblingSpecs[${i}] mode 'mask' requires .mask.`);
      return buildMaskEmbedChildAndRegion(
        hostSDF, spec.guestSDF, spec.mask, spec.hostTransform ?? null, params, callContext, spec.precomputed ?? null, sourceDescriptor
      );
    }
    const anchor = spec.anchor ?? { x: 0, y: 0, z: 0 };
    return buildAnchorEmbedChildAndRegion(
      hostSDF, spec.guestSDF, anchor, params, callContext, spec.precomputed ?? null, sourceDescriptor
    );
  });
}

/**
 * Build a TRUE-SIBLING multi-guest embed evaluator as a STANDALONE flat
 * tree — thin wrapper around buildMultiGuestEmbedChildren above.
 * Behaviorally unchanged from before this extraction.
 */
export function buildMultiGuestEmbedGeometryNode(hostSDF, siblingSpecs, options = {}) {
  const { maxDepth = 8 } = options;

  const callContext = { originalPoint: { x: 0, y: 0, z: 0 }, cs: [], t: 0 };
  const hostAdapter = (p) => hostSDF(p, callContext.cs, callContext.t);
  const children = buildMultiGuestEmbedChildren(hostSDF, siblingSpecs, callContext);

  const root = createGeometryNode({
    geometry: hostAdapter, children, maxDepth,
    semantic: { geometry: { kind: 'numericSDF', parameters: {} } },
  });

  const evaluatorFn = (point, callStack = [], time = 0) => {
    callContext.originalPoint = point;
    callContext.cs = callStack;
    callContext.t = time;
    return evaluateGeometryNode(root, point);
  };
  evaluatorFn._hsegTree = root;
  return evaluatorFn;
}