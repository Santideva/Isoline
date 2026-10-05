// src/symbolic/Glyph.js
//
// ── Purpose ──────────────────────────────────────────────────────────────
// Isoline's Glyph Core (Tier 1.5) — promotes an already-baked, ordered or
// flood-region paint mask into an intrinsic, host-independent 2D symbolic
// representation. This IS the 3D→2D dimensional bridge, built now as the
// concrete narrow case Tier 4's general Bridge abstraction will later
// converge with — not built speculatively ahead of a real need.
//
// ── Governing invariants ────────────────────────────────────────────────
//  1. Host independence — a promoted Glyph never requires the original SDF
//     to be read, inspected, or re-evaluated.
//  2. No re-querying — promotion uses only the frames/attributes the mask
//     already captured at paint time; nothing is recomputed against live
//     geometry.
//  3. Stroke identity preserved — a multi-stroke mask remains multiple
//     strokes, never merged into one.
//  4. Shared chart — every stroke (and the flood region, when present)
//     occupies one coherent final 2D coordinate system.
//  5. No invented geometry — the rigid transform used to place one stroke's
//     chart relative to another's must never itself become a stroke
//     segment: it contributes to no stroke's length, residual, topology,
//     closure, or thickness interpolation.
//  6. Flood ≠ stroke — an unordered curvature-flooded region is projected
//     into ONE shared common frame directly; it is never forced through
//     ordered-stroke development, which would invent a traversal order
//     that never existed.
//  7. Scale preserved — normalization centers and rescales the developed
//     geometry, but the discarded scale factor is retained as
//     realWorldScale, never thrown away.
//  8. Captured attributes preserved — per-sample thickness and curvature
//     tensors pass through completely unchanged; Glyph promotion never
//     recomputes curvature.
//  9. Topology is conditional — only strokes classified closed (via the
//     Glyph's own developed 2D geometry, not the source mask) participate
//     in contour/nesting analysis; open strokes are excluded, never
//     forced closed or dropped entirely.
// 10. Deterministic capture — identical (mask, hostTransform, options)
//     always produces an identical Glyph.
//
// ── hostTransform's role ────────────────────────────────────────────────
// Mask samples are stored in the HOST'S OWN LOCAL space (pre-transform —
// see surfaceMask.js's header). hostTransform is consulted EXACTLY ONCE,
// here, to convert those local samples into the world-space geometry as it
// stood AT THE MOMENT OF CAPTURE — this is what makes distances/curvature
// physically meaningful (uniform scale genuinely changes real-world
// lengths and curvature magnitudes) while keeping the result independent
// of anything the host does AFTERWARD. hostTransform is never retained on
// the returned Glyph.
// ───────────────────────────────────────────────────────────────────────

import { developFrameSequence } from '../utils/differentialFrame.js';
import { buildTangentFrameFromNormal } from '../utils/differentialGeometry.js';
import { applyForwardTransform3D, createIdentityTransform } from '../utils/transform3D.js';
import { maskHasContent, deriveCentroidEmbedFrame } from '../utils/surfaceMask.js';
import { analyzeContourTopology } from '../utils/topology.js';

/**
 * Rotate a direction vector (no translation, no pivot) FORWARD through a
 * transform's rotation only — mirrors NodeEvaluator.js's identical private
 * helper (`_forwardRotateDirection`) exactly, same rotation order (X,Y,Z),
 * same reasoning: scale does not change a unit direction, only rotation
 * does. This is the third independent copy of this exact logic in the
 * codebase (NodeEvaluator.js, GLSLEvaluator.js, now here) — an accepted
 * existing duplication pattern, not introduced fresh by this file.
 */
function _forwardRotateDirection(dir, t) {
  const rx = t.rotateX ?? 0, ry = t.rotateY ?? 0, rz = t.rotateZ ?? 0;
  let x = dir.x, y = dir.y, z = dir.z;
  if (rx !== 0) {
    const c = Math.cos(rx), s = Math.sin(rx);
    const ny = y*c - z*s, nz = y*s + z*c;
    y = ny; z = nz;
  }
  if (ry !== 0) {
    const c = Math.cos(ry), s = Math.sin(ry);
    const nx = x*c + z*s, nz = -x*s + z*c;
    x = nx; z = nz;
  }
  if (rz !== 0) {
    const c = Math.cos(rz), s = Math.sin(rz);
    const nx = x*c - y*s, ny = x*s + y*c;
    x = nx; y = ny;
  }
  return { x, y, z };
}

function _rotate2D(u, v, theta) {
  const c = Math.cos(theta), s = Math.sin(theta);
  return { u: u*c - v*s, v: u*s + v*c };
}

/**
 * Convert one LOCAL mask sample into a WORLD-AT-CAPTURE frame plus its
 * carried-through attributes. Curvature is divided by the transform's
 * scale — mirroring the EXACT convention NodeEvaluator.js's
 * `_transformFrameToHostParentSpace` / GLSLEvaluator.js's GLSL counterpart
 * already use for the identical local→parent-space conversion (curvature
 * scales as 1/length under uniform scaling) — not a new rule invented here.
 */
function _toWorldFrame(sample, transform) {
  const scale = transform.scale ?? 1;
  const safeScale = Math.abs(scale) > 1e-6 ? scale : 1e-6;

  const point = applyForwardTransform3D({ x: sample.x, y: sample.y, z: sample.z }, transform);
  const normal = _forwardRotateDirection({ x: sample.nx, y: sample.ny, z: sample.nz }, transform);

  let tangent, bitangent;
  if (isFinite(sample.tx) && isFinite(sample.ty) && isFinite(sample.tz)) {
    tangent = _forwardRotateDirection({ x: sample.tx, y: sample.ty, z: sample.tz }, transform);
    bitangent = _forwardRotateDirection({ x: sample.bx, y: sample.by, z: sample.bz }, transform);
  } else {
    const rebuilt = buildTangentFrameFromNormal(normal);
    tangent = rebuilt.tangent;
    bitangent = rebuilt.bitangent;
  }

  return {
    point, normal, tangent, bitangent,
    thickness: sample.w ?? 1,
    curvature: {
      Sxx: (sample.Sxx ?? 0) / safeScale,
      Sxy: (sample.Sxy ?? 0) / safeScale,
      Syy: (sample.Syy ?? 0) / safeScale,
    },
  };
}

/**
 * A stroke is CLOSED iff its own developed 2D endpoints coincide within a
 * tolerance stated relative to that stroke's OWN pre-normalization
 * length2D (never a fixed absolute number, and never relative to the
 * final normalized scale, which would be circular). No duplicate closing
 * point is added or expected — matches this codebase's established
 * (topology.js) closed-contour convention: closure is implicit.
 */
function _classifyClosed(points, closureToleranceRatio, length2D) {
  if (points.length < 3) return false;
  const first = points[0], last = points[points.length - 1];
  const gap = Math.hypot(last.u - first.u, last.v - first.v);
  const eps = Math.max(closureToleranceRatio * Math.max(length2D, 1e-9), 1e-9);
  return gap <= eps;
}

/**
 * Develop every stroke independently (own local origin, own θ=0 aligned to
 * its own first tangent), then place each stroke k≥1 into the SAME chart
 * via a RIGID TRANSFORM (rotation + translation) derived from the actual
 * captured geometry between stroke k-1's last frame and stroke k's first —
 * computed via developFrameSequence on JUST that 2-frame pair, but its
 * points/length/residual/degenerateSteps are used ONLY to extract the
 * placement transform and are otherwise discarded entirely (invariant 5:
 * no invented stroke geometry).
 */
function _developStrokes(worldFrames, strokeBreaks, closureToleranceRatio) {
  const starts = [0, ...strokeBreaks].sort((a, b) => a - b);
  const rawStrokeFrames = starts
    .map((s, i) => worldFrames.slice(s, i + 1 < starts.length ? starts[i + 1] : worldFrames.length))
    .filter(arr => arr.length > 0);

  const strokes = [];
  const degeneratePlacements = [];
  let chartTheta = 0, chartOrigin = { u: 0, v: 0 };
  let prevAbsoluteHeadingAtEnd = 0, prevLastFrame = null, prevLastChartPoint = { u: 0, v: 0 };

  rawStrokeFrames.forEach((frames, k) => {
    if (k > 0) {
      // Chart-PLACEMENT transform only — see function header. This
      // developFrameSequence call's own points/length2D/flatteningResidual
      // are intentionally never read past this block.
      const placementDev = developFrameSequence([prevLastFrame, frames[0]]);
      if (placementDev.degenerateSteps.length > 0) degeneratePlacements.push(k);
      const localOffset = placementDev.points[1];
      const rotated = _rotate2D(localOffset.u, localOffset.v, prevAbsoluteHeadingAtEnd);
      chartOrigin = { u: prevLastChartPoint.u + rotated.u, v: prevLastChartPoint.v + rotated.v };
      chartTheta = prevAbsoluteHeadingAtEnd + placementDev.finalHeading;
    } else {
      chartOrigin = { u: 0, v: 0 };
      chartTheta = 0;
    }

    const dev = developFrameSequence(frames);
    const finalPoints = dev.points.map((p, idx) => {
      const rotated = _rotate2D(p.u, p.v, chartTheta);
      return {
        u: chartOrigin.u + rotated.u,
        v: chartOrigin.v + rotated.v,
        thickness: frames[idx].thickness,
        curvature: frames[idx].curvature,
        originalIndex: frames[idx].originalIndex,
      };
    });

    strokes.push({
      closed: _classifyClosed(finalPoints, closureToleranceRatio, dev.length2D),
      points: finalPoints,
      length2D: dev.length2D,
      flatteningResidual: dev.flatteningResidual,
      degenerateSteps: dev.degenerateSteps,
    });

    prevAbsoluteHeadingAtEnd = chartTheta + dev.finalHeading;
    prevLastFrame = frames[frames.length - 1];
    prevLastChartPoint = finalPoints[finalPoints.length - 1];
  });

  return { strokes, degeneratePlacements };
}

/**
 * Flood regions have no natural traversal order — see invariant 6. Every
 * sample is projected into ONE shared common frame (never each into its
 * own local frame, which would shear/fragment the result). The common
 * frame reuses surfaceMask.js's already-correct, curvature-weighted
 * centroid-frame construction (computed on the untransformed local
 * samples, then converted to world-at-capture space once) rather than
 * reimplementing curvature-weighted normal averaging a second time.
 */
function _flattenFloodRegion(mask, worldFrames, transform) {
  const [localCommon] = deriveCentroidEmbedFrame(mask);
  const commonWorld = _toWorldFrame({
    x: localCommon.c0.x, y: localCommon.c0.y, z: localCommon.c0.z,
    nx: localCommon.N.x, ny: localCommon.N.y, nz: localCommon.N.z,
    tx: localCommon.T.x, ty: localCommon.T.y, tz: localCommon.T.z,
    bx: localCommon.B.x, by: localCommon.B.y, bz: localCommon.B.z,
    w: 1, Sxx: 0, Sxy: 0, Syy: 0,
  }, transform);

  const points = worldFrames.map(f => {
    const dx = f.point.x - commonWorld.point.x, dy = f.point.y - commonWorld.point.y, dz = f.point.z - commonWorld.point.z;
    const u = dx*commonWorld.tangent.x + dy*commonWorld.tangent.y + dz*commonWorld.tangent.z;
    const v = dx*commonWorld.bitangent.x + dy*commonWorld.bitangent.y + dz*commonWorld.bitangent.z;
    return { u, v, thickness: f.thickness, curvature: f.curvature, originalIndex: f.originalIndex };
  });

  return { points };
}

/**
 * normalized = (developed - bboxCenter) / maxExtent. realWorldScale is
 * that divisor (maxExtent) — the one authoritative scale field; no
 * separate/redundant "normalizedScale" is stored. Mutates points in place
 * (safe: stroke/region point arrays hold references, not copies, so this
 * updates the Glyph's actual stored geometry directly).
 */
function _normalizeInPlace(points) {
  if (points.length === 0) return { scale: 1, boundingExtent: { minU: 0, minV: 0, maxU: 0, maxV: 0 } };
  let minU=Infinity, minV=Infinity, maxU=-Infinity, maxV=-Infinity;
  points.forEach(p => { if(p.u<minU)minU=p.u; if(p.u>maxU)maxU=p.u; if(p.v<minV)minV=p.v; if(p.v>maxV)maxV=p.v; });
  const cU = (minU+maxU)/2, cV = (minV+maxV)/2;
  const extent = Math.max(maxU-minU, maxV-minV, 1e-9);
  points.forEach(p => { p.u = (p.u-cU)/extent; p.v = (p.v-cV)/extent; });

  let nMinU=Infinity, nMinV=Infinity, nMaxU=-Infinity, nMaxV=-Infinity;
  points.forEach(p => { if(p.u<nMinU)nMinU=p.u; if(p.u>nMaxU)nMaxU=p.u; if(p.v<nMinV)nMinV=p.v; if(p.v>nMaxV)nMaxV=p.v; });
  return { scale: extent, boundingExtent: { minU: nMinU, minV: nMinV, maxU: nMaxU, maxV: nMaxV } };
}

/**
 * One-way capture: consumes an already-baked node.mask and returns a
 * Glyph, discarding the host reference. Additive to the existing paint
 * pipeline — a mask stays a live, editable mask until explicitly promoted.
 *
 * @param {object} mask          A node.mask with content (see maskHasContent).
 * @param {object} [hostTransform]  The host's transform AT CAPTURE TIME.
 *   Defaults to identity if omitted. See module header for its one-time role.
 * @param {object} [options]
 * @param {number} [options.closureToleranceRatio=0.02]  Stroke-closure
 *   tolerance, as a fraction of that stroke's own pre-normalization length2D.
 * @param {string|null} [options.sourceNodeType=null]  Provenance only.
 * @param {string} [options.id]  Defaults to a timestamp+random id.
 * @returns {object} Glyph — see file header for the full invariant list.
 */
export function promoteToGlyph(mask, hostTransform, options = {}) {
  const {
    closureToleranceRatio = 0.02,
    sourceNodeType = null,
    id = `glyph_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
  } = options;

  if (!maskHasContent(mask)) {
    throw new Error('promoteToGlyph: mask has no painted content to promote.');
  }

  const transform = hostTransform || createIdentityTransform();
  const mode = mask.mode === 'curvatureFlood' ? 'curvatureFlood' : 'geodesic';

  // Invariant 2: convert every LOCAL sample to WORLD-AT-CAPTURE exactly
  // once here — this is the only point hostTransform is ever consulted.
  const worldFrames = mask.samples.map((s, i) => Object.assign(_toWorldFrame(s, transform), { originalIndex: i }));

  let strokes = null, region = null, topology = null;
  const degeneratePlacements = [];
  const allPoints = [];

  if (mode === 'curvatureFlood') {
    region = _flattenFloodRegion(mask, worldFrames, transform);
    allPoints.push(...region.points);
    // topology stays null (its initial value) — see invariant 9 note: a
    // scattered flood region has no ordered boundary to analyze, and this
    // is explicitly "not computed for this mode," never a vacuous
    // empty-loop result.
  } else {
    const built = _developStrokes(worldFrames, mask.strokeBreaks || [], closureToleranceRatio);
    strokes = built.strokes;
    degeneratePlacements.push(...built.degeneratePlacements);
    strokes.forEach(s => allPoints.push(...s.points));
  }

  // Normalize FIRST, before building topology loops or rescaling
  // length-like fields — two reasons:
  //   1. length2D/flatteningResidual are POSITION-DERIVED quantities.
  //      _normalizeInPlace mutates every point's (u,v) in place, so
  //      leaving these two scalar fields un-rescaled (as an earlier
  //      version of this function did) left them expressed in a
  //      DIFFERENT unit scale than the very points they describe —
  //      `length2D * realWorldScale` must recover the true captured
  //      length exactly; it could not before this fix. Curvature and
  //      thickness are NOT rescaled here — they are independently
  //      captured physical attributes, already correctly scaled once via
  //      hostTransform at capture time (_toWorldFrame), and represent
  //      intrinsic surface properties independent of how a stroke happens
  //      to sit on the shared chart.
  //   2. topology.js's default tolerances are ABSOLUTE (e.g. 1e-5) — they
  //      are only meaningful against canonically-scaled (normalized)
  //      coordinates, not whatever arbitrary real-world scale the host
  //      happened to be captured at.
  const { scale: realWorldScale, boundingExtent } = _normalizeInPlace(allPoints);

  if (mode !== 'curvatureFlood') {
    strokes.forEach(s => {
      s.length2D /= realWorldScale;
      s.flatteningResidual /= realWorldScale;
    });

    const closedStrokeIndices = [];
    const closedLoops = [];
    strokes.forEach((s, i) => {
      if (!s.closed) return;
      closedStrokeIndices.push(i);
      // Drop the final (near-duplicate, within closureToleranceRatio)
      // point before handing off to topology.js — analyzeContourTopology
      // already assumes IMPLICIT closure (wraps last→first itself; see
      // its own header comment on this exact convention). Retaining an
      // explicit near-duplicate endpoint would leave a redundant,
      // near-zero-length closing edge in the loop topology.js analyzes.
      const loopPoints = s.points.length > 1 ? s.points.slice(0, -1) : s.points;
      closedLoops.push(loopPoints.map(p => ({ x: p.u, y: p.v })));
    });
    topology = { ...analyzeContourTopology(closedLoops), closedStrokeIndices };
  }

  return {
    id, capturedAt: Date.now(), sourceNodeType,
    mode, strokes, region,
    degeneratePlacements,
    boundingExtent, realWorldScale,
    topology,
  };
}