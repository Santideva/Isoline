// src/hseg/equivalenceHarness.js
//
// ── Purpose ──────────────────────────────────────────────────────────────
// STANDALONE equivalence harness — HSEG roadmap Step 2/3. Proves
// GeometryNode reproduces embedNode's REAL current CPU semantics exactly,
// as a MIGRATION GATE (per the roadmap correction): if this harness's
// tests do not pass, embedNode must NOT be migrated onto HSEG. This file
// touches NodeEvaluator.js/GLSLEvaluator.js/embedNode NOT AT ALL — it is
// read-only with respect to the existing system, importing only the same
// low-level math functions (surfaceMask.js, SDFBlending.js) embedNode's
// real evaluator itself calls, so "equivalence" is a claim about the ACTUAL
// production formula, not a reimplementation of it.
//
// ── Scope for this pass ───────────────────────────────────────────────────
// Targets embedNode's NO-GUEST STROKE-RELIEF path specifically (see
// NodeEvaluator.js's embedNode case, the `if (!guestSDF)` branch) — the
// simpler of embedNode's two modes, and the one that needs no live
// tangent-frame-field machinery to reproduce. The guest-projection path
// (multi-frame blending via frameField.js) is a natural, separate
// follow-on, not bundled into this pass.
//
// ── The composition insight this harness depends on ──────────────────────
// embedNode's real combine is NOT "blend host with a raw child value." It
// is:
//   relief  = max(dist - width, |dHost| - depth)              [the "geometry"]
//   combined = engrave ? weightedRDifference(dHost, relief, seam)
//                       : weightedRUnion(dHost, relief, seam)  [the TRUE combine]
//   result  = dHost + (combined - dHost) * edgeW               [the soft blend]
// GeometryNode's default blendOperator (host+(child-host)*weight) is
// EXACTLY the right shape for the outermost step — provided the "child"
// geometry function computes `combined` (the already-unioned/differenced
// result), not bare `relief`. This is what buildHSEGStrokeRelief assembles
// below: relief is the LEAF geometry; the true per-step combine happens
// inside a small wrapping GeometryNode whose OWN "geometry" is
// `combined`, gated by a region whose weight IS edgeW.
// ─────────────────────────────────────────────────────────────────────────

import { createGeometryNode, evaluateGeometryNode } from './GeometryNode.js';
import { evaluateMaskDistance, computeMaskDomeRadius, maskHasContent, deriveEmbedFramesFromMask, evaluateMaskAt } from '../utils/surfaceMask.js';
import { isIdentityTransform } from '../utils/transform3D.js';
import { transformFrameToHostParentSpace } from '../utils/embedFrameTransform.js';
import { buildMaskGuestProjectionGeometryNode } from './maskGuestProjectionGeometry.js';
import { weightedRUnion, weightedRDifference } from '../utils/SDFBlending.js';
import { buildGuestProjectionGeometryNode } from './guestProjectionGeometry.js';
import { buildAdaptiveFrameField, evaluateBlendedFrame, defaultFrameBandwidth } from '../utils/frameField.js';
import { buildStrokeReliefGeometryNode } from './strokeReliefGeometry.js';

function _clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function _smoothstep01(t) { const c = _clamp01(t); return c * c * (3 - 2 * c); }

/**
 * Directly evaluates embedNode's REAL no-guest stroke-relief formula,
 * verbatim from NodeEvaluator.js's embedNode case — this is the ground
 * truth the HSEG reconstruction below is checked against. Not a
 * simplification; every term here corresponds 1:1 to a line in the real
 * evaluator.
 */
export function buildReferenceStrokeRelief(hostFn, mask, params) {
  const { operation = 'emboss', width = 0.06, depth = 0.08, edgeSoftness = 0.15, seamSmoothness = 0 } = params;
  if (!maskHasContent(mask)) throw new Error('buildReferenceStrokeRelief: mask has no content.');

  const wStroke = Math.max(width, 1e-4);
  const dStroke = Math.max(depth, 1e-4);
  const softStroke = Math.min(Math.max(edgeSoftness, 0), 0.9);
  const coreR = wStroke * (1 - softStroke);
  const rejectBeyond = wStroke + dStroke;

  return (pt) => {
    const dHost = hostFn(pt);
    if (Math.abs(dHost) >= rejectBeyond) return dHost;

    const dist = evaluateMaskDistance(mask, pt);
    if (!isFinite(dist) || dist >= rejectBeyond) return dHost;

    const relief = Math.max(dist - wStroke, Math.abs(dHost) - dStroke);
    const combined = operation === 'engrave'
      ? weightedRDifference(dHost, relief, seamSmoothness)
      : weightedRUnion(dHost, relief, seamSmoothness);

    let edgeW = 1;
    if (dist > coreR) {
      const t = (dist - coreR) / Math.max(wStroke - coreR, 1e-4);
      edgeW = 1 - _smoothstep01(t);
    }
    return dHost + (combined - dHost) * edgeW;
  };
}

// buildHSEGStrokeRelief is now a THIN RE-EXPORT — the harness previously
// had its own independent copy of this construction; after migration,
// keeping two copies would mean this file's 9/9 equivalence proof no
// longer says anything about the code NodeEvaluator.js actually runs.
// This wraps the SAME production function strokeReliefGeometry.js
// exports and NodeEvaluator.js calls, adapted only for this harness's own
// (point)=>number hostFn convention used throughout its existing test
// suite (real embedNode calls use (point,callStack,time)=>number — see
// strokeReliefGeometry.js's own header for why).

export function buildHSEGStrokeRelief(hostFn, mask, params) {
  const hostSDFWithContext = (point) => hostFn(point);
  const evaluatorFn = buildStrokeReliefGeometryNode(hostSDFWithContext, mask, params);
  return (point) => evaluatorFn(point);
}

/**
 * Directly evaluates embedNode's REAL guest-projection formula, verbatim
 * — scoped to the anchor-based case (see guestProjectionGeometry.js's own
 * scope note for what's excluded). Ground truth for
 * buildHSEGGuestProjection below.
 */
export function buildReferenceGuestProjection(hostSDF, guestSDF, anchor, params) {
  const { operation = 'emboss', regionSize = 1.0, depth = 0.3, edgeSoftness = 0.25, seamSmoothness = 0 } = params;
  const rs = regionSize;
  const frames = buildAdaptiveFrameField(hostSDF, anchor, rs);
  const bandwidth = defaultFrameBandwidth(rs, frames.length);
  const FALLOFF_FRACTION = Math.min(Math.max(edgeSoftness, 0), 0.9);
  const innerR = rs * (1 - FALLOFF_FRACTION);
  const innerD = depth * (1 - FALLOFF_FRACTION);

  return (pt, cs = [], t = 0) => {
    const dHost = hostSDF(pt, cs, t);
    const { localX, localY, localZ } = evaluateBlendedFrame(frames, pt, bandwidth);
    const tangentialR = Math.sqrt(localX * localX + localY * localY);
    const absDHost = Math.abs(dHost);
    if (tangentialR >= rs || absDHost >= depth) return dHost;

    const dGuest = guestSDF({ x: localX, y: localY, z: localZ }, cs, t);
    const embedded = operation === 'engrave'
      ? weightedRDifference(dHost, dGuest, seamSmoothness)
      : weightedRUnion(dHost, dGuest, seamSmoothness);

    let wT = 1;
    if (tangentialR > innerR) {
      const x = (tangentialR - innerR) / Math.max(rs - innerR, 1e-9);
      wT = 1 - (x * x * (3 - 2 * x));
    }
    let wD = 1;
    if (absDHost > innerD) {
      const x = (absDHost - innerD) / Math.max(depth - innerD, 1e-9);
      wD = 1 - (x * x * (3 - 2 * x));
    }
    const w = wT * wD;
    return embedded * w + dHost * (1 - w);
  };
}

/**
 * Thin wrapper around the PRODUCTION guestProjectionGeometry.js function —
 * same non-duplication principle as buildHSEGStrokeRelief above.
 */
export function buildHSEGGuestProjection(hostSDF, guestSDF, anchor, params) {
  const evaluatorFn = buildGuestProjectionGeometryNode(hostSDF, guestSDF, anchor, params);
  return (pt, cs = [], t = 0) => evaluatorFn(pt, cs, t);
} 

/**
 * Directly evaluates embedNode's REAL mask-driven guest-projection
 * formula, verbatim. Ground truth for buildHSEGMaskGuestProjection below.
 */
export function buildReferenceMaskGuestProjection(hostSDF, guestSDF, hostMask, hostTransform, params) {
  const {
    operation = 'emboss', regionSize = 1.0, depth = 0.3, edgeSoftness = 0.25,
    seamSmoothness = 0, fallbackAnchor = { x: 0, y: 0, z: 0 },
  } = params;
  if (!maskHasContent(hostMask)) throw new Error('buildReferenceMaskGuestProjection: hostMask has no content.');

  let mcx = 0, mcy = 0, mcz = 0;
  hostMask.samples.forEach(s => { mcx += s.x; mcy += s.y; mcz += s.z; });
  const sN = hostMask.samples.length || 1;
  mcx /= sN; mcy /= sN; mcz /= sN;
  let maxDist = 0;
  hostMask.samples.forEach(s => {
    const dx = s.x - mcx, dy = s.y - mcy, dz = s.z - mcz;
    const d = Math.sqrt(dx*dx + dy*dy + dz*dz);
    if (d > maxDist) maxDist = d;
  });
  const domePad = computeMaskDomeRadius(hostMask.samples, hostMask.falloffRadius);
  const hostScale = Math.abs(hostTransform?.scale ?? 1);
  const maskFootprintRadius = (maxDist + domePad) * (hostScale > 1e-6 ? hostScale : 1);

  let rawFrames = deriveEmbedFramesFromMask(hostMask, 6);
  if (rawFrames.length === 0) {
    rawFrames = [{ c0: fallbackAnchor, T: {x:1,y:0,z:0}, B: {x:0,y:0,z:1}, N: {x:0,y:1,z:0}, Sxx:0, Sxy:0, Syy:0 }];
  }
  const frames = (hostTransform && !isIdentityTransform(hostTransform))
    ? rawFrames.map(f => transformFrameToHostParentSpace(f, hostTransform))
    : rawFrames;

  const userScale = hostMask.mode === 'curvatureFlood' ? Math.max(regionSize ?? 1.0, 0.05) : 1;
  const rs = Math.max(maskFootprintRadius * userScale, 1e-4);
  const bandwidth = defaultFrameBandwidth(Math.max(maskFootprintRadius, 1e-4), frames.length);

  return (pt, cs = [], t = 0) => {
    const p = { x: pt.x, y: pt.y, z: pt.z || 0 };
    const dHost = hostSDF(p, cs, t);
    const { localX, localY, localZ } = evaluateBlendedFrame(frames, p, bandwidth);
    const tangentialR = Math.sqrt(localX*localX + localY*localY);
    const absDHost = Math.abs(dHost);
    if (tangentialR >= rs || absDHost >= depth) return dHost;

    const dGuest = guestSDF({ x: localX, y: localY, z: localZ }, cs, t);
    const seamSm = seamSmoothness ?? 0;
    const embedded = operation === 'engrave'
      ? weightedRDifference(dHost, dGuest, seamSm)
      : weightedRUnion(dHost, dGuest, seamSm);

    const FALLOFF_FRACTION = Math.min(Math.max(edgeSoftness ?? 0.25, 0), 0.9);
    const innerR = rs * (1 - FALLOFF_FRACTION);
    const innerD = depth * (1 - FALLOFF_FRACTION);
    let wT = 1;
    if (tangentialR > innerR) { const x = (tangentialR - innerR) / (rs - innerR); wT = 1 - (x*x*(3-2*x)); }
    let wD = 1;
    if (absDHost > innerD) { const x = (absDHost - innerD) / (depth - innerD); wD = 1 - (x*x*(3-2*x)); }
    let w = wT * wD;

    if (hostMask.mode !== 'curvatureFlood') w = evaluateMaskAt(hostMask, p);
    return embedded * w + dHost * (1 - w);
  };
}

/** Thin wrapper around the PRODUCTION function — same non-duplication principle as the other two. */
export function buildHSEGMaskGuestProjection(hostSDF, guestSDF, hostMask, hostTransform, params) {
  const evaluatorFn = buildMaskGuestProjectionGeometryNode(hostSDF, guestSDF, hostMask, hostTransform, params);
  return (pt, cs = [], t = 0) => evaluatorFn(pt, cs, t);
}