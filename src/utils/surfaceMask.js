// src/utils/surfaceMask.js
import { buildTangentFrameFromNormal } from './differentialGeometry.js';
import { applyForwardTransform3D, isIdentityTransform } from './transform3D.js';
//
// ── Purpose ──────────────────────────────────────────────────────────────────
// Canonical data shape and CPU evaluator for a node's optional "painted
// surface region" — the universal per-node mask block, structurally parallel
// to node.transform (see transform3D.js's header for that pattern). Every
// node gets one; most are empty (mask.samples.length === 0) and cost nothing.
//
// ── Why baked samples, not live geodesic/curvature computation ─────────────
// Geodesic distance and curvature-similarity flood are both expensive,
// topology-aware computations (see surfaceGraph.js) that CANNOT run per
// query point per frame — and GLSL cannot run them at all (no dynamic graph
// traversal in a fragment shader). So all the hard reasoning happens ONCE,
// on the CPU, at "bake" time (stroke release / flood click), producing a
// capped array of surface samples that already encode the topology-aware
// answer as a per-sample weight:
//
//   Euclidean brush (live drag): every raw stroke sample, weight = 1
//   Geodesic brush (on release): dense samples grown along the surface from
//                      the stroke (surfaceGraph.buildSurfaceGraph +
//                      dijkstraGeodesic), weight =
//                      wendlandC2(geodesicDistance / falloffRadius)
//   Curvature flood:  samples grown from a click seed while curvature stays
//                      similar (surfaceGraph.curvatureFlood), weight
//                      feathered near the flood boundary
//
// Once baked, EVERY mode is queried IDENTICALLY: nearest-neighbour-ish
// Euclidean/Wendland blending of the baked (position, weight) pairs. This
// is what keeps NodeEvaluator's and GLSLEvaluator's consumption code
// mode-agnostic — see evaluateMaskAt() below and its GLSL mirror in
// GLSLEvaluator._maskFieldGLSL(). Baked samples already "know" not to cross
// a fold, because the bake step never grew the graph across one; the query
// function itself does nothing topology-aware at all — it is deliberately
// as simple as embedNode's existing frame-blending code.
// ─────────────────────────────────────────────────────────────────────────────

/** A fresh, empty mask block — the default for every node. */
export function createEmptyMask() {
  return {
    enabled: false,
    mode: 'euclidean',
    falloffRadius: 0.4,
    normalThreshold: -1,
    curvatureThreshold: 0.15,
    samples: [],
    strokeBreaks: [],
    // Persisted TRUE arc length per stroke, captured once at full/raw
    // resolution and never recomputed from (possibly decimated)
    // `samples` afterward — see arcLengthOfPoints/decimateOrderedPath.
    strokeLengths: [],
  };
}

/**
 * Smoothing amount for combining overlapping mask domes — see
 * smoothMaxJS/the GLSL smoothMax below. Not user-exposed; small enough
 * that it only softens genuinely adjacent domes, not the mask's overall
 * shape. If this ever needs tuning, expose it as a param at that point
 * rather than guessing now.
 */
export const MASK_BLEND_SMOOTHNESS = 1.5;

/**
 * Same smooth-min construction rUnion already uses (see GLSLEvaluator's
 * preamble) — kept here as a plain JS function so the CPU mask evaluator
 * can use the identical math instead of a hand-rolled approximation.
 */
function _smoothMinJS(a, b, s) {
  const k = Math.max(s * 0.05, 0.05);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

/** smoothMax(a,b) = -smoothMin(-a,-b) — the max-side counterpart. */
export function smoothMaxJS(a, b, s) {
  return -_smoothMinJS(-a, -b, s);
}

const FOLD_SOFTNESS = 0.15;

function _smoothstepLocal(edge0, edge1, x) {
  if (edge0 >= edge1) return x < edge0 ? 0 : 1;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Effective dome radius for a set of mask samples — the ACTUAL radius
 * used to draw each sample's Wendland falloff, as opposed to the raw
 * falloffRadius param alone. Floors the radius at roughly the samples'
 * own nearest-neighbor spacing, so adjacent domes meaningfully overlap
 * (a continuous ridge) instead of merely touching or leaving gaps —
 * which is what produced the scalloped/cauliflower silhouette: a union
 * of same-sized circles spaced farther apart than their own radius
 * necessarily has visible petals between centers.
 *
 * O(n²) — fine at the sample counts these paths actually see (≤64 CPU,
 * ≤24 GLSL, both already capped elsewhere).
 *
 * @param {Array}  samples          Mask sample array ({x,y,z,...})
 * @param {number} [explicitRadius] The user's own falloffRadius setting
 * @returns {number}
 */
export function computeMaskDomeRadius(samples, explicitRadius) {
  const explicit = Math.max(explicitRadius ?? 0.4, 1e-4);
  if (!Array.isArray(samples) || samples.length < 2) return explicit;

  let maxNearest = 0;
  for (let i = 0; i < samples.length; i++) {
    let best = Infinity;
    for (let j = 0; j < samples.length; j++) {
      if (i === j) continue;
      const dx = samples[i].x - samples[j].x;
      const dy = samples[i].y - samples[j].y;
      const dz = samples[i].z - samples[j].z;
      const d = Math.sqrt(dx*dx + dy*dy + dz*dz);
      if (d < best) best = d;
    }
    if (isFinite(best) && best > maxNearest) maxNearest = best;
  }
  if (maxNearest === 0) return explicit;

  // COVERAGE FLOOR, not the final answer on its own: the previous
  // version returned maxNearest*2.0 UNCONDITIONALLY once >=2 samples
  // existed, silently ignoring the user's own Falloff Radius slider —
  // which is why that slider appeared to do nothing for ordinary
  // painted strokes. Now: take whichever is LARGER of (a) the user's
  // explicit radius — the real "how wide/sharp is this stroke" control
  // — and (b) the coverage floor, which exists ONLY to guarantee no
  // interpolation gaps between samples. Shrinking Falloff Radius now
  // genuinely thins/sharpens the stroke, down to whatever density it
  // was actually painted at (bake-time sample spacing already scales
  // with it — see SceneManager.bakeGeodesicMaskForNode's stepSize) —
  // so for a sharper result, lower Falloff Radius BEFORE painting.
  const coverageFloor = maxNearest * 2.0;
  return Math.max(explicit, coverageFloor);
}

/**
 * Moves a mask from its host's own LOCAL space into the host's PARENT space (where the host's finished
 * distance function lives). Samples are stored in local space; every reader that queries with a
 * parent-space point must read this copy. Positions use the node's forward transform; normals and
 * tangents only turn; lengths scale; curvature divides by the scale. Identity transform: same object back.
 */
export function maskToParentSpace(mask, t) {
  if (!mask || !t || isIdentityTransform(t) || !Array.isArray(mask.samples) || mask.samples.length === 0) return mask;
  const raw = Math.abs(t.scale ?? 1), sc = raw > 1e-6 ? raw : 1e-6;
  const rot = (x, y, z) => {
    const rx = t.rotateX ?? 0, ry = t.rotateY ?? 0, rz = t.rotateZ ?? 0;
    if (rx !== 0) { const c = Math.cos(rx), s = Math.sin(rx), ny = y * c - z * s, nz = y * s + z * c; y = ny; z = nz; }
    if (ry !== 0) { const c = Math.cos(ry), s = Math.sin(ry), nx = x * c + z * s, nz = -x * s + z * c; x = nx; z = nz; }
    if (rz !== 0) { const c = Math.cos(rz), s = Math.sin(rz), nx = x * c - y * s, ny = x * s + y * c; x = nx; y = ny; }
    return { x, y, z };
  };
  const samples = mask.samples.map((s) => {
    const p = applyForwardTransform3D(s, t);
    const o = { ...s, x: p.x, y: p.y, z: p.z };
    if (isFinite(s.nx)) { const v = rot(s.nx, s.ny, s.nz); o.nx = v.x; o.ny = v.y; o.nz = v.z; }
    if (isFinite(s.tx)) { const v = rot(s.tx, s.ty, s.tz); o.tx = v.x; o.ty = v.y; o.tz = v.z; }
    if (isFinite(s.bx)) { const v = rot(s.bx, s.by, s.bz); o.bx = v.x; o.by = v.y; o.bz = v.z; }
    if (isFinite(s.Sxx)) { o.Sxx = s.Sxx / sc; o.Sxy = s.Sxy / sc; o.Syy = s.Syy / sc; }
    return o;
  });
  return {
    ...mask, samples,
    falloffRadius: (mask.falloffRadius ?? 0.4) * sc,
    strokeLengths: Array.isArray(mask.strokeLengths) ? mask.strokeLengths.map((l) => l * sc) : mask.strokeLengths,
  };
}

/** True if this node's mask has any painted content worth evaluating. */
export function maskHasContent(mask) {
  return !!(mask && mask.enabled !== false && Array.isArray(mask.samples) && mask.samples.length > 0);
}

/**
 * Evaluate the baked mask field at a world/local query point. This is the
 * single CPU-side source of truth GLSLEvaluator._maskFieldGLSL() must
 * mirror exactly (see that method's own header comment for the mirror).
 *
 * Combine rule: MAX across samples, not sum — overlapping brush strokes
 * (or a flood region touching itself) must not push the value past 1.0.
 *
 * @param {object} mask   from createEmptyMask() / node.mask
 * @param {{x,y,z}} pt
 * @returns {number} in [0,1]
 */
export function evaluateMaskAt(mask, pt) {
  if (!maskHasContent(mask)) return 0;
  const radius  = computeMaskDomeRadius(mask.samples, mask.falloffRadius);
  const nThresh = 1 - (mask.normalThreshold ?? -1);
  const samples = mask.samples;

  // curvatureFlood samples are an unordered AREA grown from a seed —
  // there is no meaningful "next point" relationship, so point-cloud
  // interpolation is correct there. Every OTHER mode ('euclidean' live
  // drag, 'geodesic' committed paint) represents an ORDERED PATH — a
  // stroke — and is now ALWAYS evaluated as a swept tube along that
  // path (distance to the nearest segment). Previously this only
  // applied to 'euclidean'; once a stroke baked to 'geodesic' it fell
  // back to point-cloud interpolation, which is what actually produced
  // the "patterned"/beaded look — the path's own connectivity was
  // discarded at exactly the moment it mattered most.
  if (mask.mode !== 'curvatureFlood' && samples.length >= 2) {
    return _evaluateSegmentedMask(samples, pt, radius, nThresh, mask.strokeBreaks);
  }
  return _evaluatePointMask(samples, pt, radius, nThresh);
}

/**
 * Real minimum geometric distance from pt to the nearest point on the
 * mask's own stroke path (segments for paint, nearest sample for flood),
 * respecting the same fold-rejection gate as evaluateMaskAt. Returns
 * Infinity if nothing within radius passes the gate.
 *
 * embedNode's no-guest paint-relief needs a TRUE tangential distance —
 * inverting evaluateMaskAt's coverage VALUE (an earlier version of this
 * feature did this) is not valid: coverage blends contributions in every
 * direction around each sample, not just tangentially, so treating
 * sqrt(coverage) as "1 - normalized radius" produced disconnected,
 * blob-like geometry with no reliable relationship to the actual stroke.
 */
export function evaluateMaskDistance(mask, pt) {
  if (!maskHasContent(mask)) return Infinity;
  const radius  = computeMaskDomeRadius(mask.samples, mask.falloffRadius);
  const nThresh = 1 - (mask.normalThreshold ?? -1);
  const samples = mask.samples;

  const passesGate = (nDotOffset) => {
    if (nThresh >= 1) return true;
    return (1 - _smoothstepLocal(nThresh - FOLD_SOFTNESS, nThresh, Math.abs(nDotOffset))) > 1e-4;
  };

  let minDist = Infinity;

  if (mask.mode !== 'curvatureFlood' && samples.length >= 2) {
    const breakSet = new Set(mask.strokeBreaks || []);
    for (let i = 0; i < samples.length; i++) {
      const isStart = i === 0 || breakSet.has(i);
      const isEnd = i === samples.length - 1 || breakSet.has(i + 1);
      if (isStart && isEnd) {
        // Isolated single-sample stroke (a dab, or a stroke left with one dot
        // by a seam split): contribute as a point, matching the GLSL
        // _maskDistanceGLSL and _evaluateSegmentedMask behaviour.
        const s = samples[i];
        const dx = pt.x - s.x, dy = pt.y - s.y, dz = pt.z - s.z;
        const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
        if (dist < radius && dist < minDist) {
          const nDotOffset = dist > 1e-6 ? (dx*s.nx + dy*s.ny + dz*s.nz) / dist : 0;
          if (passesGate(nDotOffset)) minDist = dist;
        }
        continue;
      }
      if (isEnd) continue; // last sample of a multi-sample stroke: no outgoing segment
      const a = samples[i], b = samples[i + 1];
      const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
      const abLenSq = abx*abx + aby*aby + abz*abz;
      const apx = pt.x - a.x, apy = pt.y - a.y, apz = pt.z - a.z;
      const t = abLenSq > 1e-10
        ? Math.max(0, Math.min(1, (apx*abx + apy*aby + apz*abz) / abLenSq))
        : 0;
      const cx = a.x + abx*t, cy = a.y + aby*t, cz = a.z + abz*t;
      const dx = pt.x - cx, dy = pt.y - cy, dz = pt.z - cz;
      const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
      if (dist >= radius || dist >= minDist) continue;
      const nx = a.nx + (b.nx - a.nx) * t, ny = a.ny + (b.ny - a.ny) * t, nz = a.nz + (b.nz - a.nz) * t;
      const nLen = Math.sqrt(nx*nx + ny*ny + nz*nz) || 1;
      const nDotOffset = dist > 1e-6 ? (dx*nx + dy*ny + dz*nz) / (dist*nLen) : 0;
      if (passesGate(nDotOffset)) minDist = dist;
    }
  } else {
    samples.forEach(s => {
      const dx = pt.x - s.x, dy = pt.y - s.y, dz = pt.z - s.z;
      const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
      if (dist >= radius || dist >= minDist) return;
      const nDotOffset = dist > 1e-6 ? (dx*s.nx + dy*s.ny + dz*s.nz) / dist : 0;
      if (passesGate(nDotOffset)) minDist = dist;
    });
  }

  return minDist;
}

function _evaluatePointMask(samples, pt, radius, nThresh) {
  let sumW = 0;
  let sumWeighted = 0;
  let missProduct = 1;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const dx = pt.x - s.x, dy = pt.y - s.y, dz = pt.z - s.z;
    const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
    if (dist >= radius) continue;

    // PINHOLE FIX: at dist≈0 (right at a stroke/flood-seed center) the
    // direction is undefined. Defaulting to 0 ("no deviation") rather
    // than 1 ("maximally misaligned") is required — the old "1" default
    // made a sample reject ITSELF at its own location, producing a
    // visible pinhole (or, for engrave, a bump) exactly where painted.
    const nDotOffset = dist > 1e-6
      ? (dx*s.nx + dy*s.ny + dz*s.nz) / dist
      : 0;

    const foldGate = nThresh >= 1
      ? 1
      : 1 - _smoothstepLocal(nThresh - FOLD_SOFTNESS, nThresh, Math.abs(nDotOffset));
    if (foldGate <= 1e-4) continue;

    const r = dist / radius;
    const kernel = ((1 - r) ** 4 * (4 * r + 1)) * foldGate;
    sumW += kernel;
    sumWeighted += kernel * (s.w ?? 1);
    missProduct *= (1 - kernel);
  }

  if (sumW <= 1e-6) return 0;
  const envelope = 1 - missProduct;
  const localAverage = Math.min(sumWeighted / sumW, 1);
  return Math.max(0, Math.min(envelope * localAverage, 1));
}

function _evaluateSegmentedMask(samples, pt, radius, nThresh, strokeBreaks = []) {
  const breakSet = new Set(strokeBreaks || []);
  const n = samples.length;
  let sumW = 0;
  let sumWeighted = 0;
  let missProduct = 1;

  const contributePoint = (s) => {
    const dx = pt.x - s.x, dy = pt.y - s.y, dz = pt.z - s.z;
    const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
    if (dist >= radius) return;
    const nDotOffset = dist > 1e-6
      ? (dx*s.nx + dy*s.ny + dz*s.nz) / dist
      : 0;
    const foldGate = nThresh >= 1
      ? 1
      : 1 - _smoothstepLocal(nThresh - FOLD_SOFTNESS, nThresh, Math.abs(nDotOffset));
    if (foldGate <= 1e-4) return;
    const r = dist / radius;
    const kernel = ((1 - r) ** 4 * (4 * r + 1)) * foldGate;
    sumW += kernel;
    sumWeighted += kernel * (s.w ?? 1);
    missProduct *= (1 - kernel);
  };

  const contributeSegment = (a, b) => {
    const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
    const abLenSq = abx*abx + aby*aby + abz*abz;
    const apx = pt.x - a.x, apy = pt.y - a.y, apz = pt.z - a.z;
    const tParam = abLenSq > 1e-10
      ? Math.max(0, Math.min(1, (apx*abx + apy*aby + apz*abz) / abLenSq))
      : 0;
    const cx = a.x + abx*tParam, cy = a.y + aby*tParam, cz = a.z + abz*tParam;
    const dx = pt.x - cx, dy = pt.y - cy, dz = pt.z - cz;
    const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
    if (dist >= radius) return;
    const nx = a.nx + (b.nx - a.nx) * tParam, ny = a.ny + (b.ny - a.ny) * tParam, nz = a.nz + (b.nz - a.nz) * tParam;
    const nLen = Math.sqrt(nx*nx + ny*ny + nz*nz) || 1;
    const nDotOffset = dist > 1e-6 ? (dx*nx + dy*ny + dz*nz) / (dist*nLen) : 0;
    const foldGate = nThresh >= 1
      ? 1
      : 1 - _smoothstepLocal(nThresh - FOLD_SOFTNESS, nThresh, Math.abs(nDotOffset));
    if (foldGate <= 1e-4) return;
    const r = dist / radius;
    const kernel = ((1 - r) ** 4 * (4 * r + 1)) * foldGate;
    const aw = a.w ?? 1, bw = b.w ?? 1;
    const segW = aw + (bw - aw) * tParam;
    sumW += kernel;
    sumWeighted += kernel * segW;
    missProduct *= (1 - kernel);
  };

  for (let i = 0; i < n; i++) {
    const isStart = i === 0 || breakSet.has(i);
    const isEnd   = i === n - 1 || breakSet.has(i + 1);
    if (isStart && isEnd) {
      // An isolated single-point "stroke" (a click/dab) — no segment
      // exists for it at all, so give it a direct point contribution
      // instead of silently contributing nothing.
      contributePoint(samples[i]);
    } else if (!breakSet.has(i + 1) && i + 1 < n) {
      contributeSegment(samples[i], samples[i + 1]);
    }
  }

  if (sumW <= 1e-6) return 0;
  const envelope = 1 - missProduct;
  const localAverage = Math.min(sumWeighted / sumW, 1);
  return Math.max(0, Math.min(envelope * localAverage, 1));
}

// CPU-side / storage decimation ceiling for a mask's baked sample array.
// CORRECTION to a previous version of this comment: this constant is NOT
// actually shared with GLSLEvaluator's fixed-slot shader unroll — that
// unroll has its own, independent, smaller constant (GLSL_MASK_CAP = 24,
// defined locally in GLSLEvaluator._maskFieldGLSL/_maskDistanceGLSL),
// which further decimates whatever this cap already produced. Raising
// MAX_MASK_SAMPLES therefore does NOT change GLSL/Ray March rendering
// cost or complexity — only CPU-path cost (marching squares/cubes
// previews, click-picking sphere-tracing, node thumbnails) and saved-scene
// size, both cheap at typical scale. The GLSL cap has its own hard
// compile-time-cost reasoning (see MAX_EMBED_FRAMES in frameField.js for
// the measured precedent — 6→3 frames cut compile time from 7-16s) and
// should be changed independently, with its own profiling, not here.
export const MAX_MASK_SAMPLES = 64;

// ── Adaptive mask sample budget ─────────────────────────────────────────
// See bakeGeodesicMaskForNode (SceneManager.js) for the call site. Replaces
// a single fixed cap applied regardless of how much was actually painted —
// a fixed cap is what produced the "earlier strokes get sparser as you
// paint more" bug: each new stroke's raw points compete with every prior
// stroke for the SAME unchanging pool, so enough total content eventually
// starves everything painted earlier, no matter how fair the split. Sizing
// the budget from real geometric content (arc length) means short strokes
// stay near full fidelity, and the pool only grows when there is genuinely
// more to represent — up to MASK_CAP_MAX, a tunable CPU-cost ceiling, not
// a hard constraint (see MAX_MASK_SAMPLES's comment above).
export const MASK_CAP_MIN = 12;
export const MASK_CAP_MAX = 128;
export const MASK_SAMPLES_PER_UNIT_LENGTH = 18; // tuning knob — eyeball against real strokes

/**
 * Chord-length sum along an ordered point array — the standard polyline
 * approximation of arc length. IMPORTANT, per this file's other comments:
 * only accurate at or near the resolution the stroke was ORIGINALLY
 * captured at. Calling this on an already-decimated point set
 * underestimates true length (straight chords between sparse points cut
 * corners) — this is exactly why decimateOrderedPath below takes a
 * `strokeLengths` parameter instead of relying on this function alone to
 * re-derive length from whatever points currently happen to survive.
 */
export function arcLengthOfPoints(points) {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    len += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  }
  return len;
}

export function computeTotalArcLength(samples, strokeBreaks = [], strokeLengths = null) {
  // Prefer summing PERSISTED per-stroke lengths — see arcLengthOfPoints'
  // comment for why recomputing via chord-sum on `samples` (which may
  // already be decimated) systematically underestimates real content.
  // Falls back to the old chord-sum-across-everything behavior only when
  // no persisted lengths exist (masks saved before this field existed).
  if (Array.isArray(strokeLengths) && strokeLengths.length > 0) {
    const sum = strokeLengths.reduce((a, b) => a + (isFinite(b) ? b : 0), 0);
    if (sum > 1e-6) return sum;
  }
  if (!Array.isArray(samples) || samples.length < 2) return 0;
  const breakSet = new Set(strokeBreaks || []);
  let len = 0;
  for (let i = 1; i < samples.length; i++) {
    if (breakSet.has(i)) continue;
    const a = samples[i - 1], b = samples[i];
    len += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  }
  return len;
}

/**
 * Adaptive replacement for a flat sample cap. Grows with real painted
 * content, plus a small flat allowance per distinct stroke so short dabs
 * still read cleanly, clamped to [MASK_CAP_MIN, MASK_CAP_MAX].
 */
export function computeAdaptiveMaskCap(totalArcLength, strokeCount = 1) {
  const safeStrokeCount = Math.max(1, strokeCount);
  if (!isFinite(totalArcLength) || totalArcLength <= 1e-6) {
    // Degenerate case: pure single-point dabs have no arc length to size
    // a budget from — give each its own point rather than collapsing them.
    return Math.max(MASK_CAP_MIN, Math.min(MASK_CAP_MAX, safeStrokeCount));
  }
  const target = Math.round(totalArcLength * MASK_SAMPLES_PER_UNIT_LENGTH) + safeStrokeCount * 2;
  return Math.max(MASK_CAP_MIN, Math.min(MASK_CAP_MAX, target));
}

// Standalone from computeAdaptiveMaskCap above (CPU array's own clamp) —
// this is the RAW, unclamped ideal sample count for a given amount of
// painted content. It's the density formula GLSLEvaluator's tier
// resolver (_resolveMaskGlslTier) clamps into its OWN, much smaller,
// GLSL-compile-cost-bound tier list (see GLSLEvaluator.js's
// GLSL_MASK_TIERS) instead of this file's [MASK_CAP_MIN, MASK_CAP_MAX]
// range. One shared formula, two different clamps for two genuinely
// different cost models — CPU array size vs. GLSL shader compile cost.
export function estimateDesiredMaskSampleCount(totalArcLength, strokeCount = 1) {
  const safeStrokeCount = Math.max(1, strokeCount);
  if (!isFinite(totalArcLength) || totalArcLength <= 1e-6) {
    return safeStrokeCount;
  }
  return Math.round(totalArcLength * MASK_SAMPLES_PER_UNIT_LENGTH) + safeStrokeCount * 2;
}

/**
 * Decimate a baked sample array down to MAX_MASK_SAMPLES via even striding
 * rather than blind truncation — keeps a representative spread across the
 * whole painted region instead of silently dropping everything after the
 * first 64 (which, for a long stroke, would only keep the start).
 */
export function decimateSamples(samples, cap = MAX_MASK_SAMPLES) {
  if (!Array.isArray(samples) || samples.length <= cap) return samples || [];
  if (cap <= 0) return [];

  // Farthest-point sampling: greedily keep whichever remaining point is
  // farthest (by minimum distance) from everything already kept. This
  // keeps the decimated set spatially REPRESENTATIVE of the full
  // painted area. Plain index-striding has no such guarantee — it can
  // silently retain a tight cluster while dropping every sample that
  // was bridging a gap elsewhere, which is exactly what starved
  // evaluateMaskAt of nearby samples and produced visible facets in the
  // embedded geometry. O(cap * n): trivial at the sample counts this
  // ever runs on (n <= 64, cap <= 64/24).
  const n = samples.length;
  const minDistSq = new Float64Array(n).fill(Infinity);
  const selected = [];

  let current = 0; // deterministic seed
  for (let picked = 0; picked < cap; picked++) {
    selected.push(samples[current]);
    minDistSq[current] = -1; // mark selected — never re-picked

    let bestIdx = -1;
    let bestDist = -1;
    for (let i = 0; i < n; i++) {
      if (minDistSq[i] < 0) continue;
      const s = samples[i], c = samples[current];
      const dx = s.x - c.x, dy = s.y - c.y, dz = s.z - c.z;
      const d = dx*dx + dy*dy + dz*dz;
      if (d < minDistSq[i]) minDistSq[i] = d;
      if (minDistSq[i] > bestDist) { bestDist = minDistSq[i]; bestIdx = i; }
    }
    if (bestIdx === -1) break; // fewer than `cap` distinct points available
    current = bestIdx;
  }

  return selected;
}

/**
 * Decimate an ORDERED path (paint stroke samples + their strokeBreaks)
 * down to `cap` entries while preserving POINT ORDER and stroke
 * boundaries — unlike decimateSamples() (farthest-point sampling),
 * which would scramble a path's connectivity and silently corrupt the
 * swept-tube evaluation _evaluateSegmentedMask depends on.
 *
 * Each stroke (the sub-range between consecutive break points) is
 * decimated independently by even index stride, sharing the cap
 * proportionally to its own length, and always keeping its own first
 * and last point so endpoints are never lost.
 *
 * @returns {{ samples: Array, strokeBreaks: number[] }}
 */
/**
 * Apportion `cap` points across strokes proportional to `weights`
 * (arc length, or point count as a degenerate fallback) via the
 * largest-remainder method. Unlike rounding each stroke's share
 * independently — which can overshoot the cap when several strokes round
 * up simultaneously — this guarantees the returned counts sum to AT MOST
 * cap, never exceed a stroke's own available point count, and give every
 * non-empty stroke at least 1 point whenever cap allows it. Any capacity
 * freed by a stroke shorter than its ideal share is redistributed to the
 * remaining strokes, iterating until stable.
 */
function apportionStrokeCounts(weights, lengths, cap) {
  const n = weights.length;
  const alloc = new Array(n).fill(0);
  const finalized = new Array(n).fill(false);
  let remainingCap = cap;

  for (let pass = 0; pass <= n; pass++) {
    const active = [];
    for (let i = 0; i < n; i++) if (!finalized[i] && lengths[i] > 0) active.push(i);
    if (active.length === 0) break;

    const activeWeightSum = active.reduce((s, i) => s + weights[i], 0);
    const ideal = active.map(i =>
      activeWeightSum > 1e-9 ? (weights[i] / activeWeightSum) * remainingCap : remainingCap / active.length
    );
    const floors = ideal.map(v => Math.max(1, Math.floor(v)));
    const used = floors.reduce((a, b) => a + b, 0);
    let leftover = Math.max(0, remainingCap - used);

    const remainders = ideal.map(v => v - Math.floor(v));
    const order = active.map((_, k) => k).sort((x, y) => remainders[y] - remainders[x]);
    const provisional = [...floors];
    let k = 0;
    while (leftover > 0 && order.length > 0) {
      provisional[order[k % order.length]]++;
      leftover--;
      k++;
    }

    let anyFinalizedThisPass = false;
    active.forEach((i, idx) => {
      if (provisional[idx] >= lengths[i]) {
        alloc[i] = lengths[i];
        finalized[i] = true;
        remainingCap -= lengths[i];
        anyFinalizedThisPass = true;
      }
    });

    if (!anyFinalizedThisPass) {
      active.forEach((i, idx) => { alloc[i] = Math.min(provisional[idx], lengths[i]); });
      break;
    }
  }

  // Degenerate-case safety net: more concurrent strokes than the cap can
  // give even 1 point each. Trim from the currently-largest allocations
  // until the total fits exactly, never below 1.
  let total = alloc.reduce((a, b) => a + b, 0);
  while (total > cap) {
    let maxIdx = -1, maxVal = 1;
    for (let i = 0; i < n; i++) if (alloc[i] > maxVal) { maxVal = alloc[i]; maxIdx = i; }
    if (maxIdx === -1) break;
    alloc[maxIdx]--;
    total--;
  }

  return alloc;
}

export function decimateOrderedPath(samples, strokeBreaks, cap = MAX_MASK_SAMPLES, strokeLengths = null) {
  const starts = [0, ...(strokeBreaks || [])].sort((a, b) => a - b);

  if (!Array.isArray(samples) || samples.length <= cap) {
    // Even when no decimation runs, return strokeLengths aligned to the
    // current strokes, so callers can persist it unconditionally rather
    // than special-casing "did decimation actually happen".
    if (Array.isArray(strokeLengths) && strokeLengths.length === starts.length) {
      return { samples: samples || [], strokeBreaks: strokeBreaks || [], strokeLengths: [...strokeLengths] };
    }
    const strokes0 = starts.map((s, i) => {
      const e = i + 1 < starts.length ? starts[i + 1] : (samples ? samples.length : 0);
      return (samples || []).slice(s, e);
    });
    return { samples: samples || [], strokeBreaks: strokeBreaks || [], strokeLengths: strokes0.map(arcLengthOfPoints) };
  }

  const strokesRaw = starts.map((s, i) => {
    const e = i + 1 < starts.length ? starts[i + 1] : samples.length;
    return samples.slice(s, e);
  });
  // Persisted lengths aligned to strokesRaw's ORIGINAL indices, before
  // dropping empty strokes, so persisted[i] still matches strokesRaw[i].
  const persistedRaw = strokesRaw.map((_, i) =>
    (strokeLengths && strokeLengths[i] !== undefined) ? strokeLengths[i] : null
  );
  const nonEmpty = strokesRaw
    .map((stroke, i) => ({ stroke, persisted: persistedRaw[i] }))
    .filter(p => p.stroke.length > 0);
  const strokes = nonEmpty.map(p => p.stroke);

  // Per-stroke weight. Prefer the PERSISTED true length — captured once
  // when the stroke was at full/raw resolution — over recomputing it from
  // whatever points currently survive. See arcLengthOfPoints' comment for
  // why recomputing on an already-decimated stroke was the actual,
  // compounding root cause of strokes thinning further with every
  // additional stroke painted: each bake compared an accurately-measured
  // NEW stroke against an increasingly UNDERESTIMATED measurement of
  // every OLDER, already-decimated one. Falls back to a fresh chord-sum
  // only when no persisted value exists (masks saved before this fix).
  const lengths = strokes.map((stroke, i) => {
    const p = nonEmpty[i].persisted;
    return (p != null && isFinite(p) && p > 0) ? p : arcLengthOfPoints(stroke);
  });
  const totalArcLength = lengths.reduce((a, b) => a + b, 0);
  const weights = totalArcLength > 1e-6 ? lengths : strokes.map(s => s.length);

  const keeps = apportionStrokeCounts(weights, strokes.map(s => s.length), cap);

  const outSamples = [];
  const outBreaks = [];
  const outStrokeLengths = [];

  strokes.forEach((stroke, strokeIdx) => {
    const keep = keeps[strokeIdx];
    if (outSamples.length > 0) outBreaks.push(outSamples.length);
    outStrokeLengths.push(lengths[strokeIdx]);

    if (keep >= stroke.length) {
      outSamples.push(...stroke);
      return;
    }
    for (let i = 0; i < keep; i++) {
      const idx = Math.min(
        stroke.length - 1,
        Math.round((i / (keep - 1 || 1)) * (stroke.length - 1))
      );
      outSamples.push(stroke[idx]);
    }
  });

  return { samples: outSamples, strokeBreaks: outBreaks, strokeLengths: outStrokeLengths };
}

/**
 * Convert baked mask samples into the {c0,T,B,N,Sxx,Sxy,Syy} frame-array
 * shape evaluateBlendedFrame() (frameField.js) expects, so a painted
 * region can build embedNode's OWN local coordinate frame — REPLACING
 * buildAdaptiveFrameField's anchor-centered field when
 * maskSource==='paintedRegion', rather than only reshaping its boundary.
 *
 * Decimated independently from the mask's own (possibly much denser)
 * sample array — good FRAMING needs a handful of well-spread points, not
 * a dense point cloud; using all of them would multiply per-pixel cost in
 * the GLSL unroll for no positional benefit. Falls back to reconstructing
 * a tangent frame from the normal alone (via the same Gram-Schmidt method
 * computeLocalFrame itself uses) for any sample missing tangent data —
 * e.g. a scene saved before this frame-carrying upgrade.
 *
 * @param {object} mask
 * @param {number} [maxFrames=6]  Must not exceed GLSLEvaluator's
 *   MAX_EMBED_FRAMES — kept at the frameField.js default.
 * @returns {Array<{c0,T,B,N,Sxx,Sxy,Syy}>}
 */
export function deriveEmbedFramesFromMask(mask, maxFrames = 6) {
  if (!maskHasContent(mask)) return [];
  const picked = decimateSamples(mask.samples, maxFrames);
  return picked.map(s => {
    const N = { x: s.nx, y: s.ny, z: s.nz };
    let T, B;
    if (isFinite(s.tx) && isFinite(s.ty) && isFinite(s.tz)) {
      T = { x: s.tx, y: s.ty, z: s.tz };
      B = { x: s.bx, y: s.by, z: s.bz };
    } else {
      const rebuilt = buildTangentFrameFromNormal(N);
      T = rebuilt.tangent;
      B = rebuilt.bitangent;
    }
    return {
      c0: { x: s.x, y: s.y, z: s.z },
      T, B, N,
      Sxx: s.Sxx ?? 0, Sxy: s.Sxy ?? 0, Syy: s.Syy ?? 0,
    };
  });
}

/**
 * Collapse an entire painted/flooded mask into ONE coherent local frame —
 * the average position and average (renormalized) facing direction of
 * every sample — rather than deriveEmbedFramesFromMask's 6 scattered
 * anchor points. Curvature (Sxx/Sxy/Syy) is combined as TENSORS in a
 * shared ambient basis (each sample's own T/B are already 3-vectors in
 * one common coordinate system, so their outer products can be summed
 * validly), then re-projected into the collapsed frame's own (T,B) —
 * summing raw Sxx/Sxy/Syy across samples directly would be invalid,
 * since those numbers are only meaningful relative to each sample's OWN
 * tangent basis.
 */
export function deriveCentroidEmbedFrame(mask) {
  if (!maskHasContent(mask)) return [];
  const samples = mask.samples;
  const n = samples.length;

  // Curvature-magnitude weight per sample. A sample sitting on a
  // distinctive feature (an edge, a fillet, a bump) now pulls the
  // collapsed anchor and its facing direction toward itself more than a
  // sample on an ambient flat part of the same patch. EPS is a floor so
  // an all-flat patch (curvature ~0 everywhere) degrades gracefully to
  // plain uniform averaging rather than every weight collapsing to 0/0.
  const EPS = 1e-3;
  const weights = samples.map(s => {
    if (!isFinite(s.Sxx)) return EPS;
    return Math.sqrt(s.Sxx*s.Sxx + 2*s.Sxy*s.Sxy + s.Syy*s.Syy) + EPS;
  });
  let wSum = 0; weights.forEach(w => wSum += w);

  let cx = 0, cy = 0, cz = 0;
  samples.forEach((s, i) => { cx += s.x*weights[i]; cy += s.y*weights[i]; cz += s.z*weights[i]; });
  cx /= wSum; cy /= wSum; cz /= wSum;

  // Normal — now ALSO curvature-weighted (previously a plain average).
  // Still fundamentally a linear combination: two flat facets meeting at
  // a hard fold can share IDENTICAL (near-zero) curvature while facing
  // completely different directions, so curvature weighting cannot
  // rescue a region that genuinely spans a fold — the degeneracy check
  // below is the honest signal for that case, not a fix for it.
  let nx = 0, ny = 0, nz = 0;
  samples.forEach((s, i) => { nx += s.nx*weights[i]; ny += s.ny*weights[i]; nz += s.nz*weights[i]; });
  const nLen = Math.sqrt(nx*nx + ny*ny + nz*nz);
  const degenerate = nLen < wSum * 0.4; // summed normals mostly cancelled out
  const N = degenerate
    ? { x: 0, y: 1, z: 0 }   // stable but arbitrary fallback
    : { x: nx / nLen, y: ny / nLen, z: nz / nLen };
  const { tangent: T, bitangent: B } = buildTangentFrameFromNormal(N);

  // Curvature tensor combination is UNCHANGED — it is already
  // self-weighting, since a near-flat sample's own Sxx/Sxy/Syy contribute
  // near-nothing to the sum regardless of any extra factor.
  const M = [[0,0,0],[0,0,0],[0,0,0]];
  let curvCount = 0;
  samples.forEach(s => {
    if (!isFinite(s.Sxx) || !isFinite(s.tx)) return;
    const sT = { x: s.tx, y: s.ty, z: s.tz };
    const sB = { x: s.bx, y: s.by, z: s.bz };
    const addOuter = (u, v, w) => {
      M[0][0] += w*u.x*v.x; M[0][1] += w*u.x*v.y; M[0][2] += w*u.x*v.z;
      M[1][0] += w*u.y*v.x; M[1][1] += w*u.y*v.y; M[1][2] += w*u.y*v.z;
      M[2][0] += w*u.z*v.x; M[2][1] += w*u.z*v.y; M[2][2] += w*u.z*v.z;
    };
    addOuter(sT, sT, s.Sxx);
    addOuter(sB, sB, s.Syy);
    addOuter(sT, sB, s.Sxy);
    addOuter(sB, sT, s.Sxy);
    curvCount++;
  });

  let Sxx = 0, Sxy = 0, Syy = 0;
  if (curvCount > 0) {
    const inv = 1 / curvCount;
    const applyM = (v) => ({
      x: M[0][0]*v.x + M[0][1]*v.y + M[0][2]*v.z,
      y: M[1][0]*v.x + M[1][1]*v.y + M[1][2]*v.z,
      z: M[2][0]*v.x + M[2][1]*v.y + M[2][2]*v.z,
    });
    const dot = (a, b) => a.x*b.x + a.y*b.y + a.z*b.z;
    const MT = applyM(T), MB = applyM(B);
    Sxx = inv * dot(T, MT);
    Syy = inv * dot(B, MB);
    Sxy = inv * dot(T, MB);
  }

  return [{
    c0: { x: cx, y: cy, z: cz }, T, B, N, Sxx, Sxy, Syy,
    _degenerateNormal: degenerate,
  }];
}