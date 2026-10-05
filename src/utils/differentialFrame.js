// src/utils/differentialFrame.js
//
// ── Purpose ──────────────────────────────────────────────────────────────────
// THE Differential Frame Service named in the Isoline roadmap (Tier 1.1) —
// this file is the single canonical entry point for it, closing out 1.1.
// "Service" does not mean the frame math was moved or rewritten here: F0
// construction and curvature still LIVE in differentialGeometry.js, and
// multi-frame field blending still LIVES in frameField.js — both were
// already correct, tested, and depended upon by embedNode before this pass.
// What this file adds are two things:
//   1. F1 = DF0 — how a tangent frame ITSELF changes as you move across the
//      surface, or through time. This is genuinely new math, not a
//      repackaging — see the module note in differentialGeometry.js's header
//      on why "normalize again" is not the same operation.
//   2. A single, documented RE-EXPORT surface (see the export block below)
//      so a consumer needing "the frame service" — F0, Tier 1/2 curvature,
//      multi-frame fields, AND F1/transport/temporal — has one place to
//      import from, with the relationship between all three source files
//      written down in one spot, rather than three files each partially
//      explaining their own slice with no map connecting them.
// Every existing call site that imports computeLocalFrame/etc. directly
// from differentialGeometry.js, or buildAdaptiveFrameField/etc. directly
// from frameField.js, is completely unaffected — this is additive, not a
// migration, and nothing needed to move for 1.1 to be honestly closed.
//
// ── Same abstraction boundary as differentialGeometry.js ────────────────────
// Every function below takes sdfFn: (point) => number and nothing else no
// graph awareness, no node types, no knowledge of whether the caller is a
// paint tool, an embedNode, or a future animation portal. Keep it that way.
//
// ── Why "transport" is the load-bearing idea here ────────────────────────────
// computeLocalFrame (differentialGeometry.js) builds a tangent frame from
// scratch at every point, using a fixed helper vector to pick a starting
// tangent direction via Gram-Schmidt. Two DIFFERENT points, computed
// independently, can end up with tangent directions that disagree for no
// geometric reason — just because the helper-vector tie-break landed
// differently. Comparing two such frames directly would report fake
// variation that has nothing to do with the real surface.
//
// transportFrame() fixes this: instead of rebuilding the destination frame
// from scratch, it carries the SOURCE frame's tangent direction over,
// projecting it into the destination's own (correctly, freshly computed)
// tangent plane. Two frames built this way are directly comparable, and
// their difference is a meaningful measurement of how the surface itself
// is turning — not an artifact of how the frame was constructed.
//
// This is a first-order continuous transport, not exact geodesic parallel
// transport. That is intentional and sufficient here — a perfectly smooth
// global frame does not exist on every surface (a sphere provably cannot
// have one), so the goal is a LOCAL, well-behaved transport with an
// documented, deterministic fallback at the rare degenerate step, not a
// global guarantee nothing here claims to provide.
// ─────────────────────────────────────────────────────────────────────────────

import {
  computeGradient3D,
  computeNormal3D,
  buildTangentFrameFromNormal,
  computeLocalFrame,
  computeShapeOperator2x2,
  computePrincipalCurvatures3D,
  computeMeanCurvature3D,
  snapToNearestSurface,
  raymarchToSurface,
  fibonacciSphereSamples,
  epsilonForScale,
} from './differentialGeometry.js';
import {
  buildAdaptiveFrameField,
  evaluateBlendedFrame,
  defaultFrameBandwidth,
  wendlandC2,
} from './frameField.js';

// ── Consolidated re-export surface (closes Tier 1.1) ─────────────────────────
// F0 (single-point frame + curvature), from differentialGeometry.js — the
// implementation stays there; this only re-exports already-correct,
// already-tested bindings so a caller can `import { computeLocalFrame,
// computeFrameVariation, buildAdaptiveFrameField } from
// './differentialFrame.js'` and get the WHOLE frame service — F0 through
// F1, single-frame through multi-frame field — from one module, without
// this file's own F1/transport functions (defined below) needing to know
// or care which underlying file anything else came from.
export {
  computeGradient3D,
  computeNormal3D,
  buildTangentFrameFromNormal,
  computeLocalFrame,
  computeShapeOperator2x2,
  computePrincipalCurvatures3D,
  computeMeanCurvature3D,
  snapToNearestSurface,
  raymarchToSurface,
  fibonacciSphereSamples,
  epsilonForScale,
};
// Multi-frame field blending, from frameField.js — same non-duplication
// principle. buildAdaptiveFrameField/evaluateBlendedFrame remain the
// GLSL/CPU-parity-critical implementations documented in frameField.js's
// own header (see its CPU/GLSL parity guarantee note) — re-exported here,
// not reimplemented.
export {
  buildAdaptiveFrameField,
  evaluateBlendedFrame,
  defaultFrameBandwidth,
  wendlandC2,
};

/**
 * Carry a known frame at one surface point to a NEARBY surface point,
 * continuously — see the module header for why this matters.
 *
 * @param {Function} sdfFn         point => number
 * @param {{point,normal,tangent,bitangent}} fromFrame  a frame already
 *   built by computeLocalFrame (or a previous transportFrame call) — its
 *   OWN point does not need to equal toPointGuess; only its tangent is used
 *   as the thing being carried over.
 * @param {{x,y,z}} toPointGuess   an approximate destination — will be
 *   snapped onto the true surface.
 * @param {number} [eps]
 * @param {number} [gradEps]
 * @returns {{point,normal,tangent,bitangent}|null}  null if the destination
 *   has a degenerate gradient (no stable surface there to transport onto).
 */
export function transportFrame(sdfFn, fromFrame, toPointGuess, eps = 0.001, gradEps = 1e-8) {
  if (!fromFrame || !toPointGuess) return null;

  // Land on the TRUE surface near the guess.
  const p = snapToNearestSurface(sdfFn, toPointGuess, 4, eps, gradEps);

  // The genuinely correct normal AT THE DESTINATION — never copied from
  // fromFrame. Only the tangent orientation is carried; the normal is
  // always freshly, honestly computed at the new location.
  const normal = computeNormal3D(sdfFn, p, eps, gradEps);
  if (!normal) return null;

  // Project the SOURCE tangent into the destination's tangent plane:
  // T' = normalize(T - (T·N')N'). This is the actual "carry it over" step.
  const T0 = fromFrame.tangent;
  const dot = T0.x * normal.x + T0.y * normal.y + T0.z * normal.z;
  const tx = T0.x - dot * normal.x;
  const ty = T0.y - dot * normal.y;
  const tz = T0.z - dot * normal.z;
  const tLenSq = tx * tx + ty * ty + tz * tz;

  let tangent, bitangent;
  if (tLenSq < 1e-10) {
    // Degenerate: the source tangent is (near-)parallel to the destination
    // normal — the surface direction rotated close to 90° over this one
    // step. For a genuinely small eps this should be rare. Documented,
    // deterministic fallback rather than dividing by ~zero: build a fresh
    // frame at the destination the same way computeLocalFrame always has.
    // This is the one place continuity can visibly break, and it is an
    // accepted edge case, not a bug to chase — see the module header.
    const built = buildTangentFrameFromNormal(normal);
    tangent = built.tangent;
    bitangent = built.bitangent;
  } else {
    const tLen = Math.sqrt(tLenSq);
    tangent = { x: tx / tLen, y: ty / tLen, z: tz / tLen };
    // Same right-handed convention as buildTangentFrameFromNormal: B = N×T.
    bitangent = {
      x: normal.y * tangent.z - normal.z * tangent.y,
      y: normal.z * tangent.x - normal.x * tangent.z,
      z: normal.x * tangent.y - normal.y * tangent.x,
    };
  }

  return { point: p, normal, tangent, bitangent };
}

/**
 * How much a known frame changes as you step a small distance ALONG THE
 * SURFACE in a given direction — the directional derivative ∇_d F0 from the
 * spec. Steps to point ± eps·direction, transports the frame to each
 * (see transportFrame — this is what makes the two neighbor frames
 * comparable), then central-differences the ambient tangent/bitangent/
 * normal vectors.
 *
 * PRECONDITION, mirroring computeShapeOperator2x2's own contract: `frame`
 * must be the caller's own frame AT `point` (from computeLocalFrame or a
 * prior transportFrame) — never recomputed here. `direction` should be a
 * unit vector lying in that frame's tangent plane — in practice, always
 * frame.tangent or frame.bitangent (see computeFrameVariation below, which
 * calls this with both).
 *
 * @returns {{dT,dB,dN,magnitude,directions}|null}
 *   dT/dB/dN — raw derivative vectors (ambient space, units: 1/world-unit).
 *   magnitude — combined "speed" of frame change, sqrt(|dT|²+|dB|²+|dN|²).
 *   directions — { dT, dB, dN } each normalized (or null if that particular
 *     component's derivative is ~zero) — the (Mk, F̂k) magnitude/direction
 *     split the spec asks for, so a later consumer can tell "how much" from
 *     "which way" independently.
 *   null if either neighbor has a degenerate gradient.
 */
export function computeFrameDerivative(sdfFn, point, frame, direction, eps = 0.001, gradEps = 1e-8) {
  if (!frame || !direction) return null;

  const guessPlus = {
    x: point.x + eps * direction.x,
    y: point.y + eps * direction.y,
    z: point.z + eps * direction.z,
  };
  const guessMinus = {
    x: point.x - eps * direction.x,
    y: point.y - eps * direction.y,
    z: point.z - eps * direction.z,
  };

  const framePlus  = transportFrame(sdfFn, frame, guessPlus,  eps, gradEps);
  const frameMinus = transportFrame(sdfFn, frame, guessMinus, eps, gradEps);
  if (!framePlus || !frameMinus) return null;

  const inv2eps = 1 / (2 * eps);
  const dT = {
    x: (framePlus.tangent.x - frameMinus.tangent.x) * inv2eps,
    y: (framePlus.tangent.y - frameMinus.tangent.y) * inv2eps,
    z: (framePlus.tangent.z - frameMinus.tangent.z) * inv2eps,
  };
  const dB = {
    x: (framePlus.bitangent.x - frameMinus.bitangent.x) * inv2eps,
    y: (framePlus.bitangent.y - frameMinus.bitangent.y) * inv2eps,
    z: (framePlus.bitangent.z - frameMinus.bitangent.z) * inv2eps,
  };
  const dN = {
    x: (framePlus.normal.x - frameMinus.normal.x) * inv2eps,
    y: (framePlus.normal.y - frameMinus.normal.y) * inv2eps,
    z: (framePlus.normal.z - frameMinus.normal.z) * inv2eps,
  };

  const magnitude = Math.sqrt(
    dT.x*dT.x + dT.y*dT.y + dT.z*dT.z +
    dB.x*dB.x + dB.y*dB.y + dB.z*dB.z +
    dN.x*dN.x + dN.y*dN.y + dN.z*dN.z
  );

  const normalizeOrNull = (v) => {
    const len = Math.sqrt(v.x*v.x + v.y*v.y + v.z*v.z);
    return len > 1e-9 ? { x: v.x/len, y: v.y/len, z: v.z/len } : null;
  };

  return {
    dT, dB, dN,
    magnitude,
    directions: { dT: normalizeOrNull(dT), dB: normalizeOrNull(dB), dN: normalizeOrNull(dN) },
  };
}

/**
 * The full F1 = DF0 at a point: how the frame changes moving along EACH of
 * its own two tangent directions. This is the top-level entry point most
 * callers want — the single-direction computeFrameDerivative above is the
 * building block it's made from.
 *
 * @returns {{alongTangent, alongBitangent}|null}  each in the shape
 *   computeFrameDerivative returns; null if either directional derivative
 *   could not be computed (a neighbor fell off the edge of a stable region).
 */
export function computeFrameVariation(sdfFn, point, frame, eps = 0.001, gradEps = 1e-8) {
  if (!frame) return null;
  const alongTangent   = computeFrameDerivative(sdfFn, point, frame, frame.tangent,   eps, gradEps);
  const alongBitangent = computeFrameDerivative(sdfFn, point, frame, frame.bitangent, eps, gradEps);
  if (!alongTangent || !alongBitangent) return null;
  return { alongTangent, alongBitangent };
}

/**
 * How a frame changes over TIME at a fixed spatial location, for an
 * animated surface — spec §14's ∂F0/∂t. Reuses transportFrame exactly as
 * computeFrameDerivative does, just walking through time instead of across
 * the surface: the "same point" on a moving surface is found at the new
 * time by re-snapping the old point onto the new surface and carrying the
 * old tangent over, continuously, the same way a spatial neighbor's frame
 * is carried over above.
 *
 * Deliberately takes two ALREADY-TIME-FROZEN sdf functions rather than a
 * (point, time)-taking one, to keep this file's functions consistent with
 * differentialGeometry.js's plain point-only contract — callers bake time
 * in themselves, e.g. `(pt) => rawSdf(pt, [], t)`.
 *
 * Also returns the tangential/normal decomposition of the surface's own
 * motion (spec §13: St = St‖ + St⊥) as a free byproduct, since it falls out
 * of the same two frames.
 *
 * @param {Function} sdfFnAtT        point => number, frozen at time T
 * @param {Function} sdfFnAtTPlusDt  point => number, frozen at time T+dt
 * @param {{point,normal,tangent,bitangent}} frameAtT  known frame at time T
 * @param {number} dt   time step (seconds) — must be non-zero
 * @param {number} [eps]
 * @param {number} [gradEps]
 * @returns {{dNormal,dTangent,dBitangent,motion,motionNormal,motionTangential,frameAtTPlusDt}|null}
 */
export function computeTemporalFrameDerivative(sdfFnAtT, sdfFnAtTPlusDt, frameAtT, dt, eps = 0.001, gradEps = 1e-8) {
  if (!frameAtT || !isFinite(dt) || Math.abs(dt) < 1e-12) return null;

  // Find "the same point" on the surface as it stands at T+dt, carrying
  // the T-frame's tangent over continuously — exactly transportFrame's job,
  // just with time as the axis being stepped instead of surface position.
  const frameAtTPlusDt = transportFrame(sdfFnAtTPlusDt, frameAtT, frameAtT.point, eps, gradEps);
  if (!frameAtTPlusDt) return null;

  const invDt = 1 / dt;
  const dNormal = {
    x: (frameAtTPlusDt.normal.x - frameAtT.normal.x) * invDt,
    y: (frameAtTPlusDt.normal.y - frameAtT.normal.y) * invDt,
    z: (frameAtTPlusDt.normal.z - frameAtT.normal.z) * invDt,
  };
  const dTangent = {
    x: (frameAtTPlusDt.tangent.x - frameAtT.tangent.x) * invDt,
    y: (frameAtTPlusDt.tangent.y - frameAtT.tangent.y) * invDt,
    z: (frameAtTPlusDt.tangent.z - frameAtT.tangent.z) * invDt,
  };
  const dBitangent = {
    x: (frameAtTPlusDt.bitangent.x - frameAtT.bitangent.x) * invDt,
    y: (frameAtTPlusDt.bitangent.y - frameAtT.bitangent.y) * invDt,
    z: (frameAtTPlusDt.bitangent.z - frameAtT.bitangent.z) * invDt,
  };

  // St — how the surface point itself moved, split into the part that
  // slides ALONG the surface (tangential) and the part that pushes the
  // surface OUT/IN (normal) — spec §13.
  const motion = {
    x: (frameAtTPlusDt.point.x - frameAtT.point.x) * invDt,
    y: (frameAtTPlusDt.point.y - frameAtT.point.y) * invDt,
    z: (frameAtTPlusDt.point.z - frameAtT.point.z) * invDt,
  };
  const nDotMotion = motion.x*frameAtT.normal.x + motion.y*frameAtT.normal.y + motion.z*frameAtT.normal.z;
  const motionNormal = {
    x: nDotMotion * frameAtT.normal.x,
    y: nDotMotion * frameAtT.normal.y,
    z: nDotMotion * frameAtT.normal.z,
  };
  const motionTangential = {
    x: motion.x - motionNormal.x,
    y: motion.y - motionNormal.y,
    z: motion.z - motionNormal.z,
  };

  return { dNormal, dTangent, dBitangent, motion, motionNormal, motionTangential, frameAtTPlusDt };
}

// ═══════════════════════════════════════════════════════════════════════════
// ── Discrete planar development ──────────────────────────────────────────────
// Distinct tool from transportFrame above: transportFrame always needs a LIVE
// sdfFn (it recomputes a fresh normal at the destination). developFrameSequence
// takes an already-CAPTURED, DETACHED sequence of frames — e.g. a baked paint
// mask's per-sample {point,normal,tangent,bitangent} — with no sdfFn access at
// all. This is the appropriate tool once frames are already captured and no
// longer connected to their host, which is exactly Glyph.js's situation.
// ═══════════════════════════════════════════════════════════════════════════

function _cross(a,b){return {x:a.y*b.z-a.z*b.y, y:a.z*b.x-a.x*b.z, z:a.x*b.y-a.y*b.x};}
function _dot(a,b){return a.x*b.x+a.y*b.y+a.z*b.z;}
function _sub(a,b){return {x:a.x-b.x,y:a.y-b.y,z:a.z-b.z};}
function _scale(a,s){return {x:a.x*s,y:a.y*s,z:a.z*s};}
function _len(a){return Math.sqrt(_dot(a,a));}
function _normalize(a){const l=_len(a); return l>1e-12 ? {x:a.x/l,y:a.y/l,z:a.z/l} : {x:0,y:0,z:0};}

/** Rotate vector v about unit axis by angle radians (Rodrigues' formula). */
function _rodrigues(v, axis, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const axv = _cross(axis, v);
  const aDotV = _dot(axis, v);
  return {
    x: v.x*c + axv.x*s + axis.x*aDotV*(1-c),
    y: v.y*c + axv.y*s + axis.y*aDotV*(1-c),
    z: v.z*c + axv.z*s + axis.z*aDotV*(1-c),
  };
}

/**
 * Discretely "unroll" an ordered sequence of ALREADY-KNOWN, DETACHED surface
 * frames onto a flat 2D chart. See the module header for why this needs no
 * live sdfFn. Full construction (five explicit steps, matching the design
 * discussion this function was specified from):
 *
 *   1. Chart basis: θ_0 = 0 (chart +u aligns with frames[0].tangent),
 *      (u_0,v_0) = (0,0).
 *   2. Transport T_i toward frame i+1 via the MINIMAL rotation that carries
 *      N_i onto N_{i+1} (axis = normalize(N_i×N_{i+1}), angle = acos(N_i·N_{i+1}),
 *      Rodrigues' formula) — a rigid rotation, so the transported T_i'
 *      automatically lands in the tangent plane at i+1 (T_i'·N_{i+1}=0)
 *      with zero extra twist introduced.
 *   3. Reconcile: Δθ_i = atan2((T_i'×T_{i+1})·N_{i+1}, T_i'·T_{i+1}) — the
 *      signed angle, in the tangent plane at i+1, from the transported
 *      tangent to the ACTUAL captured one. This is, by definition, the
 *      discrete geodesic curvature contribution of this step. θ_{i+1} =
 *      θ_i + Δθ_i.
 *   4. Displacement: project the 3D chord d_i=p_{i+1}-p_i onto the tangent
 *      plane AT i (d_∥ = d_i - (d_i·N_i)N_i), express in frame i's own
 *      local (T_i,B_i) basis as (dx,dy), then rotate by the heading θ_i
 *      already established at frame i into the chart's global axes.
 *   5. Residual: |d_i·N_i| per step (the discarded normal component),
 *      summed. NOT a general flattening-error bound — it measures exactly
 *      one thing: how much of each captured chord pointed out of that
 *      chord's own local tangent plane. Named flatteningResidual; treat
 *      the name as shorthand for that precise, narrower quantity.
 *
 * CONSEQUENCE (used directly by this function's own test suite): for ANY
 * exact geodesic, on ANY surface, Δθ_i ≈ 0 at every step, by the literal
 * definition of geodesic curvature — independent of the surface's Gaussian
 * curvature. A closed geodesic loop on a developable (zero-Gaussian-
 * curvature) surface additionally develops into a dead-straight line.
 *
 * length2D = Σ|d_∥| is the length of the DEVELOPED polyline — distinct from
 * both the summed 3D chord length and the true intrinsic geodesic distance
 * (the latter is only approximated here, to the extent the input frames
 * were densely captured along the real surface path).
 *
 * PRECONDITION: each frame must be an orthonormal {point,normal,tangent,
 * bitangent} with bitangent = normal × tangent (the same convention
 * computeLocalFrame/buildTangentFrameFromNormal use) — not re-validated
 * here, per this file's existing precondition-over-runtime-check style.
 *
 * DEGENERACY: if N_i and N_{i+1} are antiparallel (within antiparallelEps),
 * the minimal-rotation axis is undefined. That step's index is recorded in
 * degenerateSteps and treated as an identity transport (Δθ=0 fallback) —
 * flagged, never silently guessed, per this file's established convention
 * (see transportFrame's own degenerate-step handling).
 *
 * @param {Array<{point,normal,tangent,bitangent}>} frames
 * @param {object} [options]
 * @param {number} [options.antiparallelEps=1e-6]
 * @returns {{points:Array<{u,v,originalIndex}>, length2D:number,
 *   flatteningResidual:number, degenerateSteps:number[], finalHeading:number}}
 *   finalHeading is the accumulated θ after the last step (0 for a
 *   single-frame input) — callers chaining multiple sequences (e.g.
 *   Glyph.js's multi-stroke chart placement) use this to carry heading
 *   forward without re-deriving it.
 */
export function developFrameSequence(frames, options = {}) {
  const { antiparallelEps = 1e-6 } = options;
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('developFrameSequence: frames must be a non-empty array.');
  }
  if (frames.length === 1) {
    return { points: [{ u: 0, v: 0, originalIndex: 0 }], length2D: 0, flatteningResidual: 0, degenerateSteps: [], finalHeading: 0 };
  }

  const points = [{ u: 0, v: 0, originalIndex: 0 }];
  let theta = 0;
  let length2D = 0;
  let flatteningResidual = 0;
  const degenerateSteps = [];

  for (let i = 0; i < frames.length - 1; i++) {
    const Fi = frames[i], Fj = frames[i + 1];
    const Ti = Fi.tangent, Bi = Fi.bitangent, Ni = Fi.normal;
    const Tj = Fj.tangent, Nj = Fj.normal;

    // Step 4 — displacement.
    const d = _sub(Fj.point, Fi.point);
    const dNormalComp = _dot(d, Ni);
    const dTangential = _sub(d, _scale(Ni, dNormalComp));
    const dx = _dot(dTangential, Ti);
    const dy = _dot(dTangential, Bi);

    const cosT = Math.cos(theta), sinT = Math.sin(theta);
    const du = dx * cosT - dy * sinT;
    const dv = dx * sinT + dy * cosT;
    points.push({ u: points[i].u + du, v: points[i].v + dv, originalIndex: i + 1 });

    length2D += Math.sqrt(dx * dx + dy * dy);
    flatteningResidual += Math.abs(dNormalComp);

    // Step 2 — minimal-rotation transport of Ti toward frame j.
    const nDot = Math.max(-1, Math.min(1, _dot(Ni, Nj)));
    let TiTransported;
    if (nDot > 1 - 1e-12) {
      TiTransported = Ti;
    } else if (nDot < -1 + antiparallelEps) {
      degenerateSteps.push(i);
      TiTransported = Ti;
    } else {
      const axis = _normalize(_cross(Ni, Nj));
      const phi = Math.acos(nDot);
      TiTransported = _rodrigues(Ti, axis, phi);
    }

    // Step 3 — reconcile against the actual captured T_{i+1}.
    const crossVec = _cross(TiTransported, Tj);
    const sinComp = _dot(crossVec, Nj);
    const cosComp = _dot(TiTransported, Tj);
    const dTheta = Math.atan2(sinComp, cosComp);
    theta += dTheta;
  }

  return { points, length2D, flatteningResidual, degenerateSteps, finalHeading: theta };
}