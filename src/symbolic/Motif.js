// src/symbolic/Motif.js
//
// ── Purpose ──────────────────────────────────────────────────────────────
// Isoline's Motif layer — attaches ONE explicit, confirmed symmetry
// classification to an already-promoted Glyph. This is the boundary
// between measurement and decision:
//
//   crystallography.js answers: "What symmetry transformations does this
//     represented geometry satisfy within tolerance?"
//   Motif.js answers:            "Which one of those results are we
//     assigning as this Motif's classification?"
//
// ── Governing invariants ────────────────────────────────────────────────
//  1. Motif never modifies Glyph geometry. Classification is a LABEL
//     attached to already-captured geometry, never a reshaping of it.
//  2. sourceGlyph is embedded whole, unmodified — no reconstruction, no
//     re-querying the original host (Glyph is already host-independent;
//     Motif does not need to be anything more than a thin layer on top).
//  3. symmetryAnalysis records the EVIDENCE (what was tested, what was
//     found) independently of assignedSymmetry (the DECISION made from
//     that evidence) — so a later reader can always see why a
//     classification was made, including when a user's override
//     disagrees with the measured evidence.
//  4. No confidence percentages, ever. The only evidence exposed is
//     fit: {error, tolerance} — the actual measured error against the
//     actual stated tolerance, per crystallography.js's own no-confidence-
//     score design principle. A future UI may phrase this however it
//     likes; Motif.js never manufactures a number that isn't real.
//  5. promoteToMotif's symmetryChoice is REQUIRED — never silently
//     defaulted. Three explicit forms: 'auto', {order, hasReflection},
//     or 'none'. There is no fourth, implicit path.
//  6. 'auto' is DETERMINISTIC, not a heuristic guess:
//       keep rotation hypotheses that passed tolerance
//         → choose the HIGHEST passing order
//         → independently test reflection for THAT order
//         → assign Cn or Dn
//     "Highest order that passed" is the entire rule — nothing about
//     visual appearance, shape "niceness", or probability is involved.
//  7. An explicit {order, hasReflection} choice is a CLASSIFICATION
//     OVERRIDE, not a declaration-without-evidence: Motif independently
//     MEASURES that specific claim (via crystallography.js) and stores
//     the real fit, even when the measured evidence contradicts the
//     override the user asked for. The assignedSymmetry.type/order always
//     reflect what the user asked for; fit always reflects what was
//     actually measured.
//  8. Reflection-axis mathematics is NEVER reimplemented here — every
//     reflection test is delegated to crystallography.js's own
//     testReflectionSymmetry / inferSymmetry, which already owns the
//     deterministic per-order mirror-angle generation rule.
// ───────────────────────────────────────────────────────────────────────

import {
  computeCentroid,
  testRotationalSymmetry,
  testReflectionSymmetry,
  inferSymmetry,
  describePointGroup,
} from '../Geometry/crystallography.js';

// Finite motifs (not yet tiled) are NOT subject to the crystallographic
// restriction theorem — that only applies to PERIODIC placement, which is
// Tier 2.2 Tiling's concern, not Motif's. A hand-drawn 5-petal flower is a
// perfectly legitimate motif. Default candidate list therefore spans a
// broad, generic range rather than the periodic-only {1,2,3,4,6}.
// Order 1 is deliberately INCLUDED in the tested hypothesis set (it's
// honest to record whether it passed) but is never itself treated as an
// 'auto' discovery — see _chooseAutoAssignment's own comment for why.
const DEFAULT_CANDIDATE_ORDERS = [1, 2, 3, 4, 5, 6, 7, 8];
const DEFAULT_TOLERANCE = 0.03; // safe against ANY Glyph, since Glyph's own
  // normalization already canonicalizes every Glyph's largest extent to
  // 1.0 — one fixed tolerance is meaningful uniformly, with no per-Glyph
  // rescaling needed.

/**
 * Collect the flat {x,y} point array a symmetry test should run against,
 * per the requested representation of the Glyph. These are three
 * different REPRESENTATIONS of the same Glyph for measurement purposes —
 * never three different kinds of symmetry.
 *
 * @param {object} glyph
 * @param {'all'|'closedOnly'|'region'} pointSource
 * @returns {Array<{x,y}>}
 */
function _collectAnalysisPoints(glyph, pointSource) {
  if (pointSource === 'region') {
    if (!glyph.region) {
      throw new Error(`Motif.js: pointSource:'region' requested but this Glyph has no region (mode is '${glyph.mode}', not 'curvatureFlood').`);
    }
    return glyph.region.points.map(p => ({ x: p.u, y: p.v }));
  }

  if (!glyph.strokes) {
    throw new Error(`Motif.js: pointSource:'${pointSource}' requires stroke data, but this Glyph has none (mode is '${glyph.mode}') — use pointSource:'region' instead.`);
  }

  const strokes = pointSource === 'closedOnly'
    ? glyph.strokes.filter(s => s.closed)
    : glyph.strokes; // 'all' — every stroke contributes, open or closed alike (V1 default)

  const points = [];
  strokes.forEach(s => s.points.forEach(p => points.push({ x: p.u, y: p.v })));

  if (points.length === 0) {
    throw new Error(`Motif.js: pointSource:'${pointSource}' yielded zero points for this Glyph — nothing to analyze.`);
  }
  return points;
}

/**
 * Pure analysis — produces the raw symmetry evidence for a Glyph WITHOUT
 * creating a Motif. Safe to call repeatedly; a future UI can use this to
 * show "here's what this shape looks like it has" before anyone commits
 * to a classification.
 *
 * @param {object} glyph
 * @param {object} [options]
 * @param {'all'|'closedOnly'|'region'} [options.pointSource='all']
 * @param {number[]} [options.candidateOrders]  Defaults to a broad
 *   non-crystallographic-restricted range — see DEFAULT_CANDIDATE_ORDERS.
 * @param {number} [options.tolerance]  Defaults to DEFAULT_TOLERANCE,
 *   which is safe uniformly across ANY Glyph because Glyph's own
 *   normalization already canonicalizes scale.
 * @param {{x,y}} [options.center]  Defaults to the origin — Glyph
 *   normalization already centers geometry there; recomputing a centroid
 *   would be redundant and could disagree slightly with the canonical
 *   center Glyph itself established.
 * @returns {{pointSource, candidateOrders, tolerance, center, hypotheses}}
 */
export function analyzeMotifCandidate(glyph, options = {}) {
  const {
    pointSource = 'all',
    candidateOrders = DEFAULT_CANDIDATE_ORDERS,
    tolerance = DEFAULT_TOLERANCE,
    center = { x: 0, y: 0 },
  } = options;

  const points = _collectAnalysisPoints(glyph, pointSource);
  const hypotheses = inferSymmetry(points, { candidateOrders, tolerance, center });

  return { pointSource, candidateOrders, tolerance, center, hypotheses, points };
}

/**
 * Deterministic 'auto' assignment — see invariant 6 above for the full
 * rule. Order 1 is EXCLUDED from counting as a discovery even when it
 * passes (which it trivially always does, for any point set — rotating
 * by a full 2π is the identity) — an order-1 "classification" carries no
 * actual information, so treating it as an auto-discovery would let
 * 'auto' silently succeed on every conceivable shape, defeating the
 * entire point of a symmetry classification. This does NOT hide order 1
 * from the recorded evidence — it still appears in hypotheses if tested —
 * it only means 'auto' will not SELECT it.
 *
 * @param {Array} hypotheses  from analyzeMotifCandidate
 * @param {Array<{x,y}>} points
 * @param {{x,y}} center
 * @param {number} tolerance
 * @returns {{order, error, tolerance}|null}  null = auto found nothing.
 */
function _chooseAutoAssignment(hypotheses, points, center, tolerance) {
  const passingRotations = hypotheses
    .filter(h => h.kind === 'rotation' && h.order > 1) // see doc comment — order 1 never counts as a discovery
    .sort((a, b) => b.order - a.order);

  if (passingRotations.length === 0) return null;

  const chosen = passingRotations[0];

  // Independently re-test reflection for THIS specific chosen order —
  // never inferred from whatever reflection hypotheses happened to
  // appear in the original hypothesis list for a DIFFERENT order.
  // Delegates entirely to crystallography.js's own deterministic
  // per-order mirror-angle rule (kπ/n for k=0..n-1) — reproduced here
  // only by CALLING inferSymmetry again scoped to this one order, never
  // by reimplementing the angle generation.
  const reflectionCheck = inferSymmetry(points, {
    candidateOrders: [chosen.order],
    tolerance,
    center,
  }).filter(h => h.kind === 'reflection');

  const hasReflection = reflectionCheck.length > 0;
  // Report the BEST (lowest-error) reflection fit found for this order,
  // if any passed — honest evidence, not just a boolean.
  const bestReflection = hasReflection
    ? reflectionCheck.reduce((best, r) => (r.error < best.error ? r : best))
    : null;

  return {
    order: chosen.order,
    hasReflection,
    fit: hasReflection
      ? { error: bestReflection.error, tolerance }
      : { error: chosen.error, tolerance }, // no passing reflection — report the rotation's own fit instead
  };
}

/**
 * Measure a SPECIFIC, user-claimed {order, hasReflection} classification
 * against the actual geometry — per invariant 7, this ALWAYS returns the
 * honest measured fit, independent of whether the claim passed. Used by
 * both 'auto' (indirectly, via _chooseAutoAssignment) and an explicit
 * override (directly).
 */
function _measureClaim(points, center, order, hasReflection, tolerance) {
  const rotationResult = testRotationalSymmetry(points, { order, center, tolerance });

  if (!hasReflection) {
    return { error: rotationResult.error, tolerance };
  }

  // hasReflection claimed — test it via the SAME deterministic per-order
  // axis rule crystallography.js's inferSymmetry already defines,
  // scoped to exactly this one order, and report whichever candidate
  // axis fit best (still fully delegated — no axis math here).
  const reflectionHypotheses = inferSymmetry(points, {
    candidateOrders: [order], tolerance: Infinity, center, // Infinity: we want the BEST error regardless of pass/fail, since this is an override being measured honestly, not a pass/fail search
  }).filter(h => h.kind === 'reflection');

  if (reflectionHypotheses.length === 0) {
    // Degenerate: order itself has no defined mirror angles (shouldn't
    // happen for any order >= 1, but guarded rather than assumed).
    return { error: rotationResult.error, tolerance };
  }

  const best = reflectionHypotheses.reduce((b, r) => (r.error < b.error ? r : b));
  // Combined honest error: the WORSE of the two independent claims
  // (rotation AND reflection both need to hold for a genuine Dn) — never
  // silently reporting only whichever one happened to look better.
  const combinedError = Math.max(rotationResult.error, best.error);
  return { error: combinedError, tolerance };
}

/**
 * Create a Motif — the one-way classification step. See invariants 5-7
 * for the full contract of symmetryChoice's three forms.
 *
 * @param {object} glyph
 * @param {'auto'|{order:number,hasReflection:boolean}|'none'} symmetryChoice
 *   REQUIRED. No default — see invariant 5.
 * @param {object} [options]  Same shape as analyzeMotifCandidate's options.
 * @returns {object} Motif
 * @throws {Error} if symmetryChoice is 'auto' and no rotational hypothesis
 *   (order > 1) passed tolerance — per invariant: auto-finds-nothing is a
 *   FAILED classification, never silently reinterpreted as 'none'. Retry
 *   with a looser tolerance, a different pointSource, or pass 'none'
 *   explicitly if no symmetry assignment is actually wanted.
 */
export function promoteToMotif(glyph, symmetryChoice, options = {}) {
  if (symmetryChoice === undefined || symmetryChoice === null) {
    throw new Error("Motif.js: promoteToMotif requires an explicit symmetryChoice — 'auto', {order,hasReflection}, or 'none'. There is no silent default.");
  }

  const analysis = analyzeMotifCandidate(glyph, options);
  const { points, center, tolerance } = analysis;

  let assignedSymmetry;

  if (symmetryChoice === 'none') {
    assignedSymmetry = { type: null, order: null, source: 'user-explicit-none', fit: null };

  } else if (symmetryChoice === 'auto') {
    const auto = _chooseAutoAssignment(analysis.hypotheses, points, center, tolerance);
    if (!auto) {
      throw new Error(
        "Motif.js: promoteToMotif('auto') found no rotational symmetry (order > 1) passing tolerance " +
        `${tolerance} for this Glyph's '${analysis.pointSource}' points. This is a genuine classification ` +
        "failure, not silently treated as 'none' — pass 'none' explicitly if that is truly the intended " +
        "outcome, or retry with a different pointSource/tolerance."
      );
    }
    assignedSymmetry = {
      type: auto.hasReflection ? 'Dn' : 'Cn',
      order: auto.order,
      source: 'auto',
      fit: auto.fit,
    };

  } else if (typeof symmetryChoice === 'object' && Number.isInteger(symmetryChoice.order)) {
    const { order, hasReflection = false } = symmetryChoice;
    if (order < 1) {
      throw new Error(`Motif.js: explicit symmetryChoice.order must be >= 1 (got ${order}).`);
    }
    // Measure the CLAIM honestly — this is a classification OVERRIDE
    // (invariant 7), not a declaration-without-evidence. type/order
    // always reflect exactly what was asked for; fit always reflects
    // what was actually measured, even on a mismatch.
    const fit = _measureClaim(points, center, order, hasReflection, tolerance);
    assignedSymmetry = {
      type: hasReflection ? 'Dn' : 'Cn',
      order,
      source: 'user-override',
      fit,
    };

  } else {
    throw new Error(`Motif.js: unrecognized symmetryChoice — expected 'auto', {order,hasReflection}, or 'none' (got ${JSON.stringify(symmetryChoice)}).`);
  }

  const pointGroupDescription = assignedSymmetry.type
    ? describePointGroup(assignedSymmetry.order, assignedSymmetry.type === 'Dn')
    : null;

  return {
    id: `motif_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
    createdAt: Date.now(),
    sourceGlyph: glyph, // embedded whole, unmodified — invariant 2
    symmetryAnalysis: {
      pointSource: analysis.pointSource,
      candidateOrders: analysis.candidateOrders,
      tolerance: analysis.tolerance,
      center: analysis.center,
      hypotheses: analysis.hypotheses,
    },
    assignedSymmetry,
    pointGroupDescription,
  };
}

/**
 * Thin, pure convenience wrapper — no new inference. Formats the already-
 * stored classification into a short human-readable label. A future UI
 * is free to phrase this however it likes; this is a reasonable default,
 * not the only legitimate one.
 */
export function describeMotifSymmetry(motif) {
  const s = motif.assignedSymmetry;
  if (!s.type) return 'No symmetry assigned';
  const label = `${s.type === 'Dn' ? 'D' : 'C'}${s.order}`;
  const evidence = s.fit ? ` (error ${s.fit.error.toFixed(4)} vs. tolerance ${s.fit.tolerance})` : '';
  const sourceNote = s.source === 'user-override' ? ' — user override' : s.source === 'auto' ? ' — auto-detected' : '';
  return `${label}${sourceNote}${evidence}`;
}