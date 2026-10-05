// src/geometry/crystallography.js
//
// ── Purpose ──────────────────────────────────────────────────────────────
// Pure mathematical machinery for planar crystallographic restriction,
// wallpaper-group compatibility, finite point-group description, and
// RIGOROUS symmetry testing of 2D geometric data.
//
// ── Core design principle ────────────────────────────────────────────────
// This module answers:
//   "Does this represented geometry satisfy this mathematically defined
//    symmetry transformation to within this explicitly stated tolerance?"
// It never answers:
//   "How much does this shape look like it has this symmetry?"
// There is no "confidence score" anywhere in this file. Every symmetry
// result reports a PREDICATE (symmetric: true/false) computed against an
// EXPLICIT tolerance, plus the measured error that produced that verdict
// — never a normalized, uninterpretable [0,1] heuristic.
//
// ── Representation independence ──────────────────────────────────────────
// This module has no knowledge of paint, glyphs, meshes, SDFs, or any
// Isoline UI object. It operates only on plain 2D point arrays
// ({x,y}[]). Converting a paint stroke, a mesh silhouette, or a glyph
// into such an array is the job of a DIFFERENT, future conversion layer
// — never this file's concern. See §12/§10 of the design spec this file
// implements.
//
// ── Three situations kept separate (do not conflate) ────────────────────
//   1. PERIODIC planar symmetry (translations present) — rotation order
//      is restricted to {1,2,3,4,6} by the crystallographic restriction
//      theorem. See isCrystallographicallyValid / checkLatticeCompatibility.
//   2. FINITE point symmetry (no translation, a standalone motif) — any
//      integer n >= 1 is valid; no crystallographic restriction applies.
//      See describePointGroup.
//   3. APPROXIMATE geometric data — a sampled/measured point set tested
//      against an EXACT symmetry transformation within an EXPLICIT
//      numerical tolerance. This is never treated as proof that the
//      underlying continuous shape is exactly symmetric — only that the
//      sampled representation is within the stated tolerance of being so.
//      See testRotationalSymmetry / testReflectionSymmetry / inferSymmetry.
// ─────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════════════════
// 1. Static crystallographic data
// ═══════════════════════════════════════════════════════════════════════

const PERIODIC_VALID_ORDERS = Object.freeze([1, 2, 3, 4, 6]);

/**
 * Tests whether an integer rotation order is permitted for a PERIODIC
 * (translation-containing) planar crystallographic group, per the
 * crystallographic restriction theorem: for a rotation of order n to
 * coexist with a shortest lattice translation vector t, rotating t by
 * ±2π/n and requiring the result to also be a lattice vector forces
 * 2cos(2π/n) to be an integer. Since 2cos(θ) ∈ [-2,2], this holds only
 * for n ∈ {1,2,3,4,6} — n=5 and n≥7 are mathematically excluded, not
 * merely empirically rare.
 *
 * Input is validated, not merely looked up — a defined API behavior for
 * invalid input, per this module's design requirement, is to return
 * `false` for anything that isn't a positive integer (not to throw,
 * since "is this a valid rotation order" is itself a sensible question
 * to ask of arbitrary numeric input, and `false` is a correct answer for
 * e.g. rotationOrder = 5, 0, -3, 2.5, or NaN alike — all are simply not
 * valid periodic rotation orders).
 *
 * @param {*} rotationOrder
 * @returns {boolean}
 */
export function isCrystallographicallyValid(rotationOrder) {
  return (
    Number.isInteger(rotationOrder) &&
    rotationOrder >= 1 &&
    PERIODIC_VALID_ORDERS.includes(rotationOrder)
  );
}

/**
 * WALLPAPER_GROUPS — authoritative static definitions of the 17 plane
 * symmetry groups, using their standard crystallographic (IUC) notation.
 *
 * Schema per group, chosen so groups are never falsely conflated merely
 * because they share a rotation order and a reflection flag (several
 * DISTINCT wallpaper groups share both — e.g. cm and pg both lack
 * rotation and differ only in whether reflection or glide-reflection is
 * present; p4 and p4m share order-4 rotation but differ in reflection):
 *
 *   id                 — standard IUC notation (e.g. 'p6m')
 *   highestOrder       — the highest rotation order present (1,2,3,4,6)
 *   hasReflection      — true if the group contains a true mirror line
 *   hasGlideReflection — true if the group contains a glide reflection
 *                        NOT coincident with a true mirror line
 *   independentMirrorDirections
 *                      — for groups with reflection, the number of
 *                        geometrically DISTINCT mirror-line directions
 *                        (not the count of individual mirror lines,
 *                        which is generally infinite for a periodic
 *                        pattern) — this is what distinguishes e.g. cmm
 *                        (2 directions) from cm (1 direction) even
 *                        though both have hasReflection=true and no
 *                        rotation beyond order 2.
 *
 * This static table is the SOLE source of truth for group identity in
 * this module — no function elsewhere derives or re-encodes these 17
 * classifications from a simplified boolean formula.
 */
export const WALLPAPER_GROUPS = Object.freeze([
  { id: 'p1',  highestOrder: 1, hasReflection: false, hasGlideReflection: false, independentMirrorDirections: 0 },
  { id: 'p2',  highestOrder: 2, hasReflection: false, hasGlideReflection: false, independentMirrorDirections: 0 },
  { id: 'pm',  highestOrder: 1, hasReflection: true,  hasGlideReflection: false, independentMirrorDirections: 1 },
  { id: 'pg',  highestOrder: 1, hasReflection: false, hasGlideReflection: true,  independentMirrorDirections: 0 },
  { id: 'cm',  highestOrder: 1, hasReflection: true,  hasGlideReflection: true,  independentMirrorDirections: 1 },
  { id: 'pmm', highestOrder: 2, hasReflection: true,  hasGlideReflection: false, independentMirrorDirections: 2 },
  { id: 'pmg', highestOrder: 2, hasReflection: true,  hasGlideReflection: true,  independentMirrorDirections: 1 },
  { id: 'pgg', highestOrder: 2, hasReflection: false, hasGlideReflection: true,  independentMirrorDirections: 0 },
  { id: 'cmm', highestOrder: 2, hasReflection: true,  hasGlideReflection: true,  independentMirrorDirections: 2 },
  { id: 'p4',  highestOrder: 4, hasReflection: false, hasGlideReflection: false, independentMirrorDirections: 0 },
  { id: 'p4m', highestOrder: 4, hasReflection: true,  hasGlideReflection: true,  independentMirrorDirections: 2 },
  { id: 'p4g', highestOrder: 4, hasReflection: true,  hasGlideReflection: true,  independentMirrorDirections: 1 },
  { id: 'p3',  highestOrder: 3, hasReflection: false, hasGlideReflection: false, independentMirrorDirections: 0 },
  { id: 'p3m1',highestOrder: 3, hasReflection: true,  hasGlideReflection: true,  independentMirrorDirections: 1 },
  { id: 'p31m',highestOrder: 3, hasReflection: true,  hasGlideReflection: true,  independentMirrorDirections: 1 },
  { id: 'p6',  highestOrder: 6, hasReflection: false, hasGlideReflection: false, independentMirrorDirections: 0 },
  { id: 'p6m', highestOrder: 6, hasReflection: true,  hasGlideReflection: true,  independentMirrorDirections: 2 },
]);

// ═══════════════════════════════════════════════════════════════════════
// 2. Compatibility / classification
// ═══════════════════════════════════════════════════════════════════════

/**
 * Determines which wallpaper group(s), if any, are compatible with the
 * supplied symmetry characteristics.
 *
 * IMPORTANT — this function NEVER claims more than the input permits.
 * Rotation order + reflection presence, without further lattice/generator
 * information, is generically NOT enough to uniquely identify one of the
 * 17 groups: e.g. rotationOrder=4, hasReflection=true matches BOTH p4m
 * and p4g (they differ in independentMirrorDirections, which this
 * function's current 2-argument signature has no way to supply). The
 * `options.independentMirrorDirections` parameter is OPTIONAL precisely
 * so that richer future callers (once real lattice/generator data is
 * available) can narrow the match further using the SAME static table —
 * no new classification logic, only a more specific filter over
 * WALLPAPER_GROUPS.
 *
 * KNOWN LIMIT of independentMirrorDirections as a disambiguator: it
 * cannot separate every pair it might seem to. rotationOrder=3,
 * hasReflection=true matches BOTH p3m1 and p31m, and both groups have
 * independentMirrorDirections=1 — supplying that value narrows nothing
 * for this specific pair. The two groups differ only in WHERE their
 * mirror lines sit relative to the rotation centers (through them, vs.
 * offset), which is a different geometric fact this function's
 * parameters have no way to express. A future caller with real
 * lattice/generator data would need an additional, differently-named
 * parameter for that distinction — not a reuse of independentMirrorDirections.
 *
 * @param {number} rotationOrder
 * @param {boolean} hasReflection
 * @param {object} [options]
 * @param {number} [options.independentMirrorDirections]  Optional
 *   narrowing filter — omit if unknown; supplying it may turn an
 *   ambiguous multi-group match into a unique one (e.g. order=4 cases),
 *   but see the p3m1/p31m limitation noted above — not every ambiguity
 *   is resolvable by this parameter.
 * @returns {{compatible: boolean, matchingGroups: object[], reason: string|null}}
 */
export function checkLatticeCompatibility(rotationOrder, hasReflection, options = {}) {
  if (!isCrystallographicallyValid(rotationOrder)) {
    return {
      compatible: false,
      matchingGroups: [],
      reason: `rotation order ${rotationOrder} fails the crystallographic restriction theorem — only n ∈ {1,2,3,4,6} admit a periodic (translation-containing) planar symmetry group. This order may still be valid for a FINITE (non-periodic) point group — see describePointGroup.`,
    };
  }

  let matchingGroups = WALLPAPER_GROUPS.filter(g =>
    g.highestOrder === rotationOrder && g.hasReflection === !!hasReflection
  );

  // NOTE: with the CURRENT 17-group WALLPAPER_GROUPS table, every
  // (rotationOrder, hasReflection) combination among the crystallographically
  // valid orders {1,2,3,4,6} × {true,false} has at least one match — this
  // branch is therefore unreachable today (verified: all 10 combinations
  // checked by hand against the table above). Kept as a defensive
  // safeguard, not dead code to remove — it becomes reachable the moment
  // WALLPAPER_GROUPS is ever edited to drop or restrict an entry, and a
  // silent `matchingGroups: []` with no reason would be a worse failure
  // mode than this explicit one.
  if (matchingGroups.length === 0) {
    return {
      compatible: false,
      matchingGroups: [],
      reason: `no wallpaper group has highestOrder=${rotationOrder} with hasReflection=${!!hasReflection} — this combination, while individually within the crystallographic restriction, does not correspond to any of the 17 classified groups.`,
    };
  }

  if (Number.isInteger(options.independentMirrorDirections)) {
    const narrowed = matchingGroups.filter(g => g.independentMirrorDirections === options.independentMirrorDirections);
    if (narrowed.length > 0) matchingGroups = narrowed;
    // If the supplied independentMirrorDirections doesn't narrow to
    // anything, deliberately keep the broader (unnarrowed) match rather
    // than reporting zero results — the caller's extra hint may itself
    // be wrong/unreliable, and silently discarding an otherwise-valid
    // match on that basis would violate "never claim MORE than the
    // input permits" in the other direction (claiming a contradiction
    // that isn't actually established).
  }

  return {
    compatible: true,
    matchingGroups,
    reason: matchingGroups.length > 1
      ? `rotation order and reflection presence alone are compatible with ${matchingGroups.length} distinct wallpaper groups (${matchingGroups.map(g => g.id).join(', ')}) — supply independentMirrorDirections, or richer lattice/generator data in a future version of this function, to narrow further.`
      : null,
  };
}

/**
 * Finite planar point-group description for a STANDALONE motif (no
 * translation, no crystallographic restriction — any integer n >= 1 is
 * valid here, per this module's fundamental distinction). Deliberately
 * does NOT apply isCrystallographicallyValid.
 *
 * The one constraint genuinely relevant to THIS context (rather than the
 * periodic case) concerns Dn specifically: a Dn point group's mirror
 * lines must pass through the SAME fixed center as the rotation, at
 * angles that are multiples of π/n apart — this is a structural fact
 * about what Dn IS, not an optional design choice, so it's recorded here
 * as `mirrorAngleStep` rather than left for a caller to rediscover.
 *
 * @param {number} rotationOrder  Any integer >= 1.
 * @param {boolean} hasReflection
 * @returns {{type: 'Cn'|'Dn', order: number, mirrorAngleStep: number|null}}
 * @throws {Error} if rotationOrder is not an integer >= 1 — unlike
 *   isCrystallographicallyValid (which answers a yes/no question about
 *   arbitrary input), this function is asked to DESCRIBE a group, and
 *   there is no valid Cn/Dn description for a non-positive-integer
 *   order, so silently returning a description would misrepresent the
 *   input rather than merely classify it.
 */
export function describePointGroup(rotationOrder, hasReflection) {
  if (!Number.isInteger(rotationOrder) || rotationOrder < 1) {
    throw new Error(`describePointGroup: rotationOrder must be an integer >= 1 (got ${rotationOrder}).`);
  }
  const type = hasReflection ? 'Dn' : 'Cn';
  return {
    type,
    order: rotationOrder,
    mirrorAngleStep: hasReflection ? Math.PI / rotationOrder : null,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 3. Geometric primitives underlying the rigorous tests
// ═══════════════════════════════════════════════════════════════════════

/**
 * Validates that every point in a 2D point array has finite numeric x/y
 * coordinates, throwing a clear, specific, immediate error rather than
 * letting a NaN/Infinity silently propagate through rotation/reflection
 * arithmetic and Math.hypot, where it would surface later as an
 * uninterpretable Infinity "error" value or a bare `symmetric:false`
 * with nothing indicating the INPUT itself — not the geometry — was the
 * actual problem. Consistent with this module's stated principle of
 * never silently misrepresenting a result.
 */
function _assertFinitePoints(points2D, fnName) {
  for (let i = 0; i < points2D.length; i++) {
    const p = points2D[i];
    if (!p || !isFinite(p.x) || !isFinite(p.y)) {
      throw new Error(`${fnName}: points2D[${i}] is not a valid finite {x,y} point (got ${JSON.stringify(p)}).`);
    }
  }
}

/**
 * Centroid of a finite point set — the ONLY center-estimation rule this
 * module defines, used as the deterministic default when a caller does
 * not supply an explicit center. Documented explicitly (per this
 * module's determinism requirement) as an APPROXIMATION of the true
 * rotational center of the underlying continuous shape when the input
 * is non-uniformly sampled — never silently treated as exact. Callers
 * with better information should supply `center` explicitly.
 */
export function computeCentroid(points2D) {
  if (!Array.isArray(points2D) || points2D.length === 0) {
    throw new Error('computeCentroid: requires a non-empty array of {x,y} points.');
  }
  _assertFinitePoints(points2D, 'computeCentroid');
  let sx = 0, sy = 0;
  points2D.forEach(p => { sx += p.x; sy += p.y; });
  return { x: sx / points2D.length, y: sy / points2D.length };
}

function _rotatePoint(p, center, theta) {
  const c = Math.cos(theta), s = Math.sin(theta);
  const dx = p.x - center.x, dy = p.y - center.y;
  return { x: center.x + dx * c - dy * s, y: center.y + dx * s + dy * c };
}

function _reflectPoint(p, axis) {
  // axis: { point: {x,y}, angle: number } — a line through `point` at
  // angle `angle` from the +x axis. Reflection formula: translate to
  // origin-relative-to-axis-point, reflect across a line through the
  // origin at `angle`, translate back.
  const dx = p.x - axis.point.x, dy = p.y - axis.point.y;
  const twoAngle = 2 * axis.angle;
  const c = Math.cos(twoAngle), s = Math.sin(twoAngle);
  return {
    x: axis.point.x + dx * c + dy * s,
    y: axis.point.y + dx * s - dy * c,
  };
}

/**
 * Two-sided (true) Hausdorff distance between two finite point sets:
 *   d_H(A,B) = max( sup_{a∈A} inf_{b∈B} d(a,b), sup_{b∈B} inf_{a∈A} d(a,b) )
 * Computed as an explicit max of BOTH directed distances — a common
 * implementation mistake is to compute only one direction, which fails
 * to catch the case where B contains points far from every point in A
 * even though every point in A happens to be close to some point in B.
 * Both directions are required for the "≤ ε" guarantee this module's
 * symmetry tests rely on to mean what it claims to mean.
 *
 * O(|A|·|B|) — acceptable at the point counts a painted stroke or
 * extracted contour produces (this is bake/analysis-time work, never
 * per-frame); not intended for dense mesh-scale point clouds without a
 * spatial index, which is explicitly out of scope for this module (see
 * file header: representation-specific distance measures for other
 * input types are a future conversion layer's responsibility, not this
 * function's).
 */
export function hausdorffDistance(setA, setB) {
  if (setA.length === 0 || setB.length === 0) {
    throw new Error('hausdorffDistance: both sets must be non-empty.');
  }
  _assertFinitePoints(setA, 'hausdorffDistance (setA)');
  _assertFinitePoints(setB, 'hausdorffDistance (setB)');
  const directed = (from, to) => {
    let maxMin = 0;
    from.forEach(p => {
      let minDist = Infinity;
      to.forEach(q => {
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (d < minDist) minDist = d;
      });
      if (minDist > maxMin) maxMin = minDist;
    });
    return maxMin;
  };
  return Math.max(directed(setA, setB), directed(setB, setA));
}

// ═══════════════════════════════════════════════════════════════════════
// 4. Rigorous symmetry tests
// ═══════════════════════════════════════════════════════════════════════

/**
 * Tests whether a 2D point set S satisfies rotational symmetry of the
 * given order about the given (or estimated) center, within an explicit
 * tolerance:
 *
 *   symmetric  ⟺  d_H(S, R(S)) ≤ tolerance
 *
 * where R is rotation by 2π/order about `center`, and d_H is the
 * two-sided Hausdorff distance (see hausdorffDistance's doc for exactly
 * what that predicate does and does not establish about point-to-point
 * correspondence).
 *
 * This is a VERIFIER, not a scorer: the return value's `symmetric` field
 * is a strict boolean predicate against `tolerance`, and `error` is the
 * actual measured d_H value that produced that verdict — never a
 * normalized or otherwise reinterpreted number.
 *
 * @param {Array<{x,y}>} points2D
 * @param {object} options
 * @param {number} options.order       Rotation order to test (n ≥ 1).
 * @param {{x,y}} [options.center]     Rotation center. If omitted,
 *   defaults to computeCentroid(points2D) — see that function's doc for
 *   why this is an approximation, not an assumption of exactness.
 * @param {number} options.tolerance   Required. Maximum admissible d_H,
 *   in the same units as points2D's coordinates. There is no default —
 *   per this module's determinism requirement, a tolerance must always
 *   be supplied explicitly by the caller, never silently assumed.
 * @returns {{symmetric:boolean, order:number, center:{x,y}, centerWasEstimated:boolean, tolerance:number, error:number}}
 */
export function testRotationalSymmetry(points2D, options) {
  const { order, center: suppliedCenter, tolerance } = options || {};
  if (!Number.isInteger(order) || order < 1) {
    throw new Error(`testRotationalSymmetry: options.order must be an integer >= 1 (got ${order}).`);
  }
  if (typeof tolerance !== 'number' || !(tolerance >= 0)) {
    throw new Error(`testRotationalSymmetry: options.tolerance must be an explicit non-negative number (got ${tolerance}). This module never assumes a default tolerance.`);
  }
  if (!Array.isArray(points2D) || points2D.length === 0) {
    throw new Error('testRotationalSymmetry: points2D must be a non-empty array of {x,y} points.');
  }
  _assertFinitePoints(points2D, 'testRotationalSymmetry');
  if (suppliedCenter !== undefined && (!suppliedCenter || !isFinite(suppliedCenter.x) || !isFinite(suppliedCenter.y))) {
    throw new Error(`testRotationalSymmetry: options.center must be a finite {x,y} point (got ${JSON.stringify(suppliedCenter)}).`);
  }

  const center = suppliedCenter ?? computeCentroid(points2D);
  const centerWasEstimated = suppliedCenter === undefined;
  const theta = (2 * Math.PI) / order;
  const rotated = points2D.map(p => _rotatePoint(p, center, theta));
  const error = hausdorffDistance(points2D, rotated);

  return { symmetric: error <= tolerance, order, center, centerWasEstimated, tolerance, error };
}

/**
 * Tests whether a 2D point set S satisfies reflection symmetry across a
 * specified axis, within an explicit tolerance:
 *
 *   symmetric  ⟺  d_H(S, Reflect_axis(S)) ≤ tolerance
 *
 * @param {Array<{x,y}>} points2D
 * @param {object} options
 * @param {{point:{x,y}, angle:number}} options.axis  A line through
 *   `point` at `angle` radians from the +x axis. Required and explicit —
 *   this module does not guess a default axis; see inferSymmetry for a
 *   documented, deterministic candidate-axis generation strategy used
 *   only when SEARCHING for symmetry rather than verifying a specific one.
 * @param {number} options.tolerance   Required, no default (see
 *   testRotationalSymmetry's identical requirement and rationale).
 * @returns {{symmetric:boolean, axis:{point,angle}, tolerance:number, error:number}}
 */
export function testReflectionSymmetry(points2D, options) {
  const { axis, tolerance } = options || {};
  if (!axis || !axis.point || typeof axis.angle !== 'number' || !isFinite(axis.angle)) {
    throw new Error('testReflectionSymmetry: options.axis = {point:{x,y}, angle} is required, and angle must be an explicit finite number.');
  }
  if (!isFinite(axis.point.x) || !isFinite(axis.point.y)) {
    throw new Error(`testReflectionSymmetry: options.axis.point must be a finite {x,y} point (got ${JSON.stringify(axis.point)}).`);
  }
  if (typeof tolerance !== 'number' || !(tolerance >= 0)) {
    throw new Error(`testReflectionSymmetry: options.tolerance must be an explicit non-negative number (got ${tolerance}).`);
  }
  if (!Array.isArray(points2D) || points2D.length === 0) {
    throw new Error('testReflectionSymmetry: points2D must be a non-empty array of {x,y} points.');
  }
  _assertFinitePoints(points2D, 'testReflectionSymmetry');

  const reflected = points2D.map(p => _reflectPoint(p, axis));
  const error = hausdorffDistance(points2D, reflected);

  return { symmetric: error <= tolerance, axis, tolerance, error };
}

/**
 * Searches a SPECIFIED, finite hypothesis space of rotational and
 * reflective symmetries and reports which ones satisfy testRotational/
 * ReflectionSymmetry's rigorous predicate. This function does NOT assign
 * a probability, likelihood, or confidence of symmetry — it is a search
 * over explicitly enumerated hypotheses, each independently verified by
 * the same rigorous d_H ≤ tolerance test defined above. A shape that
 * fails every candidate in `candidateOrders`/`reflectionAxes` correctly
 * returns an empty array, meaning "none of the hypotheses tested were
 * satisfied" — never "no symmetry exists" (a hypothesis outside the
 * tested space might still hold; the caller controls the search space
 * explicitly, per this module's determinism requirement).
 *
 * Reflection axis candidates, when `reflectionAxes` is omitted, are
 * generated DETERMINISTICALLY per candidate rotation order n, as the n
 * mirror angles kπ/n for k = 0..n-1 through `center` — exactly the
 * mirror-angle structure describePointGroup's `mirrorAngleStep` (= π/n)
 * defines for a Dn point group of that order. This is derived from group
 * structure (a mirror axis is only meaningful relative to a specific n),
 * not an arbitrary spacing, and is computed separately for EACH order in
 * candidateOrders — axes coinciding across orders (e.g. order 6's k=0
 * axis and order 3's k=0 axis both lie at angle 0) are tested only once.
 * Supply `reflectionAxes` explicitly to override this rule entirely.
 *
 * @param {Array<{x,y}>} points2D
 * @param {object} options
 * @param {number[]} options.candidateOrders   Rotation orders to test —
 *   required and explicit; this module does not assume a default range.
 * @param {number} options.tolerance           Required, applied to every
 *   candidate test uniformly.
 * @param {{x,y}} [options.center]              Passed through to every
 *   rotational test; defaults per testRotationalSymmetry's own rule if
 *   omitted (computed ONCE here, not re-estimated per candidate, so all
 *   rotation tests in one inferSymmetry call share one consistent center).
 * @param {Array<{point,angle}>} [options.reflectionAxes]  Explicit axis
 *   list to test for reflection; if omitted, uses the deterministic
 *   generation rule described above. Pass an empty array to skip
 *   reflection testing entirely.
 * @returns {Array<object>}  Every testRotationalSymmetry/
 *   testReflectionSymmetry result (full result object, not just a label)
 *   for which `symmetric === true`, each additionally tagged with
 *   `kind: 'rotation'|'reflection'`.
 */
export function inferSymmetry(points2D, options) {
  const { candidateOrders, tolerance, center: suppliedCenter, reflectionAxes } = options || {};
  if (!Array.isArray(candidateOrders) || candidateOrders.length === 0) {
    throw new Error('inferSymmetry: options.candidateOrders must be a non-empty array of integers — this module does not assume a default hypothesis space.');
  }
  if (typeof tolerance !== 'number' || !(tolerance >= 0)) {
    throw new Error(`inferSymmetry: options.tolerance must be an explicit non-negative number (got ${tolerance}).`);
  }
  if (!Array.isArray(points2D) || points2D.length === 0) {
    throw new Error('inferSymmetry: points2D must be a non-empty array of {x,y} points.');
  }
  _assertFinitePoints(points2D, 'inferSymmetry');
  if (suppliedCenter !== undefined && (!suppliedCenter || !isFinite(suppliedCenter.x) || !isFinite(suppliedCenter.y))) {
    throw new Error(`inferSymmetry: options.center must be a finite {x,y} point (got ${JSON.stringify(suppliedCenter)}).`);
  }

  const center = suppliedCenter ?? computeCentroid(points2D);
  const results = [];

  candidateOrders.forEach(order => {
    const result = testRotationalSymmetry(points2D, { order, center, tolerance });
    if (result.symmetric) results.push({ kind: 'rotation', ...result });
  });

  if (reflectionAxes) {
    // Explicit override — test exactly these axes, no per-order derivation.
    reflectionAxes.forEach(axis => {
      const result = testReflectionSymmetry(points2D, { axis, tolerance });
      if (result.symmetric) results.push({ kind: 'reflection', ...result });
    });
  } else {
    // Deterministic default: for EACH candidate order n, test exactly the
    // n mirror angles a Dn point group actually has — kπ/n for
    // k = 0..n-1 (per describePointGroup's own mirrorAngleStep = π/n).
    // This is derived from group structure, not an arbitrary spacing —
    // a mirror axis is only meaningful relative to a specific rotation
    // order, so this MUST run per-order, never as one flat set shared
    // across every tested order.
    //
    // Deduplicated across orders sharing a divisor relationship (e.g.
    // order 6's k=0,3 axes coincide with order 3's k=0,1 axes at angle
    // 0 and π/3) so the same physical axis is never tested twice — the
    // dedup key is the axis's angle modulo π (a line at angle θ and at
    // θ+π are the same line), rounded to avoid float-equality misses.
    const testedAngles = new Set();
    candidateOrders.forEach(n => {
      const step = Math.PI / n;
      for (let k = 0; k < n; k++) {
        const angle = k * step;
        const normalizedKey = Math.round(((angle % Math.PI) + Math.PI) % Math.PI * 1e6) / 1e6;
        if (testedAngles.has(normalizedKey)) continue;
        testedAngles.add(normalizedKey);

        const axis = { point: center, angle };
        const result = testReflectionSymmetry(points2D, { axis, tolerance });
        if (result.symmetric) results.push({ kind: 'reflection', ...result });
      }
    });
  }

  return results;
}