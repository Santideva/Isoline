// src/hseg/maskGuestProjectionGeometry.js
//
// HSEG reconstruction of embedNode's MASK-DRIVEN guest-projection path —
// distinct from guestProjectionGeometry.js (anchor-based): frames are
// derived from the host's PAINTED MASK (deriveEmbedFramesFromMask), not a
// single fixed anchor point. Genuinely different frame SOURCE, not a
// parameter variant of the anchor-based case.
//
// Status: EQUIVALENCE-PROVEN, NOT YET MIGRATED — see equivalenceHarness.js.
// NodeEvaluator.js's real mask-driven branch is UNTOUCHED and continues
// running its original inline implementation.

import { createGeometryNode, evaluateGeometryNode } from './GeometryNode.js';
import { deriveEmbedFramesFromMask, evaluateMaskAt, maskHasContent, computeMaskDomeRadius } from '../utils/surfaceMask.js';
import { evaluateBlendedFrame, defaultFrameBandwidth } from '../utils/frameField.js';
import { weightedRUnion, weightedRDifference } from '../utils/SDFBlending.js';
import { isIdentityTransform } from '../utils/transform3D.js';
import { transformFrameToHostParentSpace } from '../utils/embedFrameTransform.js';

function _clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function _smoothstep01(t) { const c = _clamp01(t); return c * c * (3 - 2 * c); }

/** See guestProjectionGeometry.js's identical function for the full
 *  rationale — same snapshot contract, same determinism requirement. */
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
 * Now EXPORTED (previously private) so multiGuestEmbedGeometry.js can
 * reuse it too — pure extraction, no behavior change.
 */
export function computeMaskFootprintRadius(hostMask, hostTransform) {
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
  return (maxDist + domePad) * (hostScale > 1e-6 ? hostScale : 1);
}

/**
 * Region-ONLY construction — the mask-driven counterpart to
 * guestProjectionGeometry.js's buildAnchorEmbedRegion. Builds the
 * frames/bandwidth/kernel-support test/bounds() for a mask-driven embed
 * WITHOUT requiring a guestSDF at all. Bounds derivation here depends on
 * the host's CURRENT shape AND its CURRENT painted mask content (both are
 * external dependencies — see the region's own `source` below) — never on
 * the guest geometry being embedded into the mask region.
 *
 * buildMaskEmbedChildAndRegion (below) calls this internally and then
 * builds combineNode (which DOES genuinely need guestSDF) on top of the
 * SAME region object — so there is exactly one place frames/bandwidth/rs/
 * the kernel-support test/bounds are computed, not a second copy.
 *
 * @param {Function} hostSDF   (point, callStack, time) => number, RAW,
 *   bound internally here.
 * @param {object} hostMask    already content-bearing mask, samples in the
 *   host's own LOCAL (pre-transform) space.
 * @param {object|null} hostTransform  host's transform, for correctly
 *   projecting mask-derived frames into the parent space hostSDF operates
 *   in. null/omitted = identity.
 * @param {object} params  { operation, regionSize, depth, edgeSoftness,
 *   seamSmoothness, fallbackAnchor }
 * @param {{cs, t}} callContext  OWNED BY THE CALLER — only cs/t are read.
 * @param {object|null} [precomputed]  optional {frames, rs, bandwidth,
 *   maskFootprintRadius} override.
 * @param {object|null} [sourceDescriptor]  optional { hostNodeId, regionId }.
 * @returns {{region: object, frames: Array, bandwidth: number, rs: number}}
 */
export function buildMaskEmbedRegion(hostSDF, hostMask, hostTransform, params, callContext, precomputed = null, sourceDescriptor = null) {
  const {
    operation = 'emboss', regionSize = 1.0, depth = 0.3, edgeSoftness = 0.25,
    seamSmoothness = 0, fallbackAnchor = { x: 0, y: 0, z: 0 },
  } = params;
  if (!maskHasContent(hostMask)) {
    throw new Error('buildMaskEmbedRegion: hostMask has no content.');
  }

  const hostAdapter = (p) => hostSDF(p, callContext.cs, callContext.t);

  const maskFootprintRadius = precomputed?.maskFootprintRadius
    ?? computeMaskFootprintRadius(hostMask, hostTransform);

  // Same hard-distance pre-check rationale as
  // guestProjectionGeometry.js's buildAnchorEmbedRegion — see that
  // function's comment for the full antipodal-point explanation.
  let frames = precomputed?.frames;
  if (!frames) {
    let rawFrames = deriveEmbedFramesFromMask(hostMask, 6);
    if (rawFrames.length === 0) {
      rawFrames = [{
        c0: fallbackAnchor, T: {x:1,y:0,z:0}, B: {x:0,y:0,z:1}, N: {x:0,y:1,z:0},
        Sxx: 0, Sxy: 0, Syy: 0,
      }];
    }
    frames = (hostTransform && !isIdentityTransform(hostTransform))
      ? rawFrames.map(f => transformFrameToHostParentSpace(f, hostTransform))
      : rawFrames;
  }

  const userScale = hostMask.mode === 'curvatureFlood'
    ? Math.max(regionSize ?? 1.0, 0.05)
    : 1;
  const rs = precomputed?.rs ?? Math.max(maskFootprintRadius * userScale, 1e-4);
  const bandwidth = precomputed?.bandwidth ?? defaultFrameBandwidth(Math.max(maskFootprintRadius, 1e-4), frames.length);

  const FALLOFF_FRACTION = _clamp01(edgeSoftness) > 0.9 ? 0.9 : _clamp01(edgeSoftness);
  const innerR = rs * (1 - FALLOFF_FRACTION);
  const innerD = depth * (1 - FALLOFF_FRACTION);
  const isFlood = hostMask.mode === 'curvatureFlood';

  // See guestProjectionGeometry.js's buildAnchorEmbedRegion for the full
  // rationale — same exact compact-support derivation, applied to THIS
  // function's own frames/bandwidth.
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
   * Conservative finite enclosure — same union-of-bandwidth-spheres
   * derivation as guestProjectionGeometry.js's buildAnchorEmbedRegion; see
   * that function's identical comment for the full rationale. Correct
   * only for THIS constructed region object (frames/bandwidth/rs are
   * fixed at construction from the host's shape AND its mask content at
   * that time).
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
    kind: 'maskGuestProjectionEquivalence',
    bounds() { return { ..._boundsBox }; },
    // Structural/runtime parameters — values the CALLER declared for THIS
    // construction. regionSizeInput is the RAW params.regionSize the
    // caller passed, kept distinct from the mask-derived `rs` actually
    // used by test() — mask samples/mode/footprint are EXCLUDED here,
    // they're external dependencies (see `source` below), not structural
    // facts of this region.
    parameters: { operation, regionSizeInput: regionSize, depth, edgeSoftness, seamSmoothness },
    // Explicit external-dependency marker. hostNodeId/regionId are null
    // when unresolved, never fabricated.
    source: {
      type: 'surfaceRegion',
      hostNodeId: sourceDescriptor?.hostNodeId ?? null,
      regionId: sourceDescriptor?.regionId ?? null,
    },
    test(p) {
      if (!isWithinKernelSupport(p)) return { active: false, weight: 0 };

      const dHost = hostAdapter(p);
      const blended = evaluateBlendedFrame(frames, p, bandwidth);
      if (!blended.valid) return { active: false, weight: 0 };
      const { localX, localY } = blended;
      const tangentialR = Math.sqrt(localX * localX + localY * localY);
      const absDHost = Math.abs(dHost);
      if (tangentialR >= rs || absDHost >= depth) return { active: false, weight: 0 };

      if (!isFlood) {
        return { active: true, weight: evaluateMaskAt(hostMask, p) };
      }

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

  return { region, frames, bandwidth, rs };
}

/**
 * Build ONE sibling's {node, region} pair for a mask-driven guest
 * embedding — THIN WRAPPER around buildMaskEmbedRegion (above) for the
 * region, plus combineNode construction (which DOES genuinely need
 * guestSDF, unlike the region itself). Pure extraction — behavior
 * byte-identical to before this refactor; re-verify against
 * equivalenceHarness.js's existing 10/10 proof.
 */
export function buildMaskEmbedChildAndRegion(hostSDF, guestSDF, hostMask, hostTransform, params, callContext, precomputed = null, sourceDescriptor = null) {
  const { operation = 'emboss', seamSmoothness = 0 } = params;

  const { region, frames, bandwidth } = buildMaskEmbedRegion(hostSDF, hostMask, hostTransform, params, callContext, precomputed, sourceDescriptor);

  const hostAdapter = (p) => hostSDF(p, callContext.cs, callContext.t);
  const guestAdapter = (p) => guestSDF(p, callContext.cs, callContext.t);

  const mapper = (p) => {
    // Safe without a validity check — see guestProjectionGeometry.js's
    // identical mapper for why (region.test already gated this point).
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
    // See guestProjectionGeometry.js's identical comment for the full
    // rationale — same 'embedding' tag, same domain-passthrough logic,
    // and the same frames/bandwidth precursor addition (see that file's
    // fuller comment on the fingerprint consequence).
    semantic: {
      mapper: { kind: 'embedding', parameters: { domain: domainBox, frames: _snapshotFrames(frames), bandwidth } },
      geometry: { kind: 'embedCombine', parameters: { operation, seamSmoothness } },
    },
  });

  return { node: combineNode, region };
}

/** Thin wrapper — behaviorally identical to before this extraction. */
export function buildMaskGuestProjectionGeometryNode(hostSDF, guestSDF, hostMask, hostTransform, params, precomputed = null) {
  const callContext = { originalPoint: { x: 0, y: 0, z: 0 }, cs: [], t: 0 };
  const hostAdapter = (p) => hostSDF(p, callContext.cs, callContext.t);
  const { node: combineNode, region } = buildMaskEmbedChildAndRegion(hostSDF, guestSDF, hostMask, hostTransform, params, callContext, precomputed);

  const root = createGeometryNode({
    geometry: hostAdapter,
    children: [{ node: combineNode, region }],
    semantic: { geometry: { kind: 'numericSDF', parameters: {} } },
  });

  return (point, callStack = [], time = 0) => {
    callContext.originalPoint = point;
    callContext.cs = callStack;
    callContext.t = time;
    return evaluateGeometryNode(root, point);
  };
}