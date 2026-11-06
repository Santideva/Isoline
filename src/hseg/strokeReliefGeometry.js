// src/hseg/strokeReliefGeometry.js
//
// PRODUCTION implementation of embedNode's no-guest stroke-relief path,
// built on HSEG Core (GeometryNode.js + InfluenceRegion.js). This is the
// migration target proven equivalent to the pre-HSEG inline formula by
// equivalenceHarness.js's buildReferenceStrokeRelief (9/9, floating-point
// exact, across emboss/engrave and multiple param combinations).
//
// equivalenceHarness.js's buildHSEGStrokeRelief is now a THIN RE-EXPORT of
// buildStrokeReliefGeometryNode below, and NodeEvaluator.js's embedNode
// case (no-guest branch) calls this SAME function — there is exactly ONE
// implementation, exercised by both the equivalence test suite and the
// live evaluator. This is what makes the equivalence proof meaningful for
// the shipped code, not just for a parallel copy of it.

import { createGeometryNode, evaluateGeometryNode } from './GeometryNode.js';
import { evaluateMaskDistance, maskHasContent } from '../utils/surfaceMask.js';
import { weightedRUnion, weightedRDifference } from '../utils/SDFBlending.js';

function _clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function _smoothstep01(t) { const c = _clamp01(t); return c * c * (3 - 2 * c); }

/**
 * Builds the no-guest stroke-relief evaluator as an HSEG GeometryNode
 * tree. Returns a function (point, callStack=[], time=0) => number,
 * matching NodeEvaluator's own SDF calling convention exactly.
 *
 * @param {Function} hostSDF   (point, callStack, time) => number — the
 *   REAL, already-resolved host SDF. NOT pre-bound to a fixed
 *   callStack/time; this function threads those through on every call.
 * @param {object} mask   Already-resolved, content-bearing mask. Caller
 *   is responsible for the maskHasContent/isPaintMask checks (matches
 *   the reference formula's own precondition).
 * @param {object} params   { operation, width, depth, edgeSoftness, seamSmoothness }
 * @returns {Function} (point, callStack=[], time=0) => number
 */
/**
 * Build just the {node, region} pair for the stroke-relief combine step,
 * WITHOUT wrapping it in its own root. Extracted so a caller (e.g.
 * NodeEvaluator.js's tiling-host embedNode branch) can attach this pair
 * as a CHILD of some OTHER node — a periodicFold-wrapped host, in
 * particular — instead of always getting a standalone flat tree. Mirrors
 * the identical extraction already done for the guest-projection paths
 * (buildAnchorEmbedChildAndRegion / buildMaskEmbedChildAndRegion).
 *
 * @param {Function} hostAdapter  (point) => number — already bound to
 *   whatever callStack/time convention the caller uses. Unlike
 *   buildStrokeReliefGeometryNode below, this does NOT build its own
 *   adapter/callContext — the caller owns that.
 */
export function buildStrokeReliefChildAndRegion(hostAdapter, mask, params, sourceDescriptor = null) {
  const { operation = 'emboss', width = 0.06, depth = 0.08, edgeSoftness = 0.15, seamSmoothness = 0 } = params;
  if (!maskHasContent(mask)) {
    throw new Error('buildStrokeReliefChildAndRegion: mask has no content.');
  }

  const wStroke = Math.max(width, 1e-4);
  const dStroke = Math.max(depth, 1e-4);
  const softStroke = Math.min(Math.max(edgeSoftness, 0), 0.9);
  const coreR = wStroke * (1 - softStroke);
  const rejectBeyond = wStroke + dStroke;

  const strokeReliefRegion = {
    kind: 'strokeReliefEquivalence',
    parameters: { operation, width, depth, edgeSoftness, seamSmoothness },
    source: {
      type: 'surfaceRegion',
      hostNodeId: sourceDescriptor?.hostNodeId ?? null,
      regionId: sourceDescriptor?.regionId ?? null,
    },
    test(pt) {
      const dHost = hostAdapter(pt);
      if (Math.abs(dHost) >= rejectBeyond) return { active: false, weight: 0 };
      const dist = evaluateMaskDistance(mask, pt);
      if (!isFinite(dist) || dist >= rejectBeyond) return { active: false, weight: 0 };
      let weight = 1;
      if (dist > coreR) {
        const t = (dist - coreR) / Math.max(wStroke - coreR, 1e-4);
        weight = 1 - _smoothstep01(t);
      }
      return { active: true, weight };
    },
  };

  const reliefCombineNode = createGeometryNode({
    geometry(pt) {
      const dHost = hostAdapter(pt);
      const dist = evaluateMaskDistance(mask, pt);
      const relief = Math.max(dist - wStroke, Math.abs(dHost) - dStroke);
      return operation === 'engrave'
        ? weightedRDifference(dHost, relief, seamSmoothness)
        : weightedRUnion(dHost, relief, seamSmoothness);
    },
    semantic: {
      geometry: { kind: 'strokeRelief', parameters: { operation, width, depth, edgeSoftness, seamSmoothness } },
    },
  });

  return { node: reliefCombineNode, region: strokeReliefRegion };
}

/**
 * Build the no-guest stroke-relief evaluator as a STANDALONE HSEG
 * GeometryNode tree — thin wrapper around buildStrokeReliefChildAndRegion
 * above, adding its own hostAdapter/callContext and root. Behaviorally
 * unchanged from before this extraction; equivalence-harness coverage is
 * for THIS function's output, which now delegates its actual construction
 * rather than duplicating it.
 *
 * @param {Function} hostSDF   (point, callStack, time) => number.
 * @param {object} mask
 * @param {object} params
 * @returns {Function} (point, callStack=[], time=0) => number
 */
export function buildStrokeReliefGeometryNode(hostSDF, mask, params, sourceDescriptor = null) {
  if (!maskHasContent(mask)) {
    throw new Error('buildStrokeReliefGeometryNode: mask has no content.');
  }

  // ── Context box ──────────────────────────────────────────────────────
  // See buildStrokeReliefChildAndRegion's own callers for why this
  // mutable box pattern is safe — JS is single-threaded and evaluation
  // here is fully synchronous.
  const callContext = { cs: [], t: 0 };
  const hostAdapter = (point) => hostSDF(point, callContext.cs, callContext.t);

  const { node: reliefCombineNode, region: strokeReliefRegion } =
    buildStrokeReliefChildAndRegion(hostAdapter, mask, params, sourceDescriptor);

  const root = createGeometryNode({
    geometry: hostAdapter,
    children: [{ node: reliefCombineNode, region: strokeReliefRegion }],
    // Tagged like every other construction root (see buildGuestProjectionGeometryNode).
    // Without this the root normalizes to 'opaque', which gives a session-only
    // fingerprint that changes on every rebuild. Evaluation is unaffected.
    semantic: { geometry: { kind: 'numericSDF', parameters: {} } },
  });

  const evaluatorFn = (point, callStack = [], time = 0) => {
    callContext.cs = callStack;
    callContext.t = time;
    return evaluateGeometryNode(root, point);
  };
  evaluatorFn._hsegTree = root;
  return evaluatorFn;
}