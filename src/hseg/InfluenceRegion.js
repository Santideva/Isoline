// src/hseg/InfluenceRegion.js
//
// ── Purpose ──────────────────────────────────────────────────────────────
// HSEG Core (Isoline roadmap Tier 2.1) — determines WHERE and HOW STRONGLY
// a GeometryNode's child may participate at a given query point.
//
// ── Two-output contract (load-bearing, not a style choice) ──────────────
// region.test(point) → { active: boolean, weight: number }
//
//   active — HARD gate. false means "do not evaluate the child's geometry
//     at all." This is the actual short-circuit embedNode's evaluator
//     already performs today (see NodeEvaluator.js's embedNode case:
//     `if (tangentialR >= rs || absDHost >= depth) return dHost;` BEFORE
//     guestSDF is ever called) — and the hint a future GPU backend would
//     use for spatial pruning (see the HSEG spec's own GPU-principle
//     section: HSEG provides semantic locality, the backend decides what
//     to do with it).
//
//   weight — SOFT participation in [0,1], meaningful only when
//     active===true. This is what embedNode's wT*wD (tangential ×
//     depth falloff) or mask-derived weight computes today, and is
//     REQUIRED for GeometryNode's blendOperator to reproduce embedNode's
//     actual feathered-edge behavior — a plain hard union would lose the
//     soft edge that makes emboss/engrave look correct today.
//
// A region that only ever returns weight===1 whenever active is a
// perfectly valid (if degenerate) region — a hard-edged region is not a
// special case this module needs to treat separately.
//
// ── Bounds ────────────────────────────────────────────────────────────────
// boundsOf(region) reports a CONSERVATIVE axis-aligned box — may
// overestimate, must never exclude any point where active could be true.
// This is reporting-only; it is never consulted by test() itself, so an
// intentionally loose bound never affects correctness, only how much a
// future spatial-pruning consumer can skip.
// ─────────────────────────────────────────────────────────────────────────

function _clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function _smoothstep(edge0, edge1, x) {
  if (edge0 >= edge1) return x < edge0 ? 0 : 1;
  const t = _clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Generic spherical region — the base case named directly in the HSEG
 * proposal's own influence-volume list (Box/Sphere/Cylinder/Capsule).
 * weight feathers to 0 over the outermost `softness` FRACTION of radius
 * (softness=0 → hard edge, weight jumps straight from 1 to inactive).
 *
 * @param {{x,y,z}} center
 * @param {number} radius
 * @param {number} [softness=0.25]  Fraction of radius over which weight
 *   feathers from 1 down to 0, ending exactly at the hard boundary.
 */
export function createSphereRegion({ center, radius, softness = 0.25 }) {
  const safeSoftness = _clamp01(softness);
  const innerRadius = radius * (1 - safeSoftness);

  return {
    kind: 'sphere',
    // Structural parameters, echoed verbatim for HSEGCompiler.normalize()
    // (see the HSEG Compilation & Materialization scope doc, Section 3's
    // "Required, additive prerequisite"). Purely descriptive — never read
    // by test()/bounds() below, so this cannot change region behavior.
    parameters: { center, radius, softness: safeSoftness },
    test(point) {
      const dx = point.x - center.x, dy = point.y - center.y, dz = point.z - center.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist >= radius) return { active: false, weight: 0 };
      if (dist <= innerRadius) return { active: true, weight: 1 };
      // Feather from 1 (at innerRadius) to 0 (at radius) — smoothstep for
      // a C1-continuous edge, matching embedNode's own falloff shape.
      const t = (dist - innerRadius) / Math.max(radius - innerRadius, 1e-9);
      return { active: true, weight: 1 - _smoothstep(0, 1, t) };
    },
    bounds() {
      return {
        minX: center.x - radius, minY: center.y - radius, minZ: center.z - radius,
        maxX: center.x + radius, maxY: center.y + radius, maxZ: center.z + radius,
      };
    },
  };
}

/**
 * Disc-in-tangent-plane × depth-along-normal region — reproduces
 * embedNode's ACTUAL region shape exactly, not an approximation of it via
 * a generic sphere. embedNode's real gate is TWO INDEPENDENT axes:
 *   - tangentialR (distance within the host's local tangent plane) vs.
 *     regionSize (rs)
 *   - absDHost (distance along the host's normal / SDF depth) vs. depth
 * with SEPARATE falloff fractions per axis (edgeSoftness governs the
 * tangential falloff; embedNode's own innerD/innerR split uses the SAME
 * edgeSoftness for both in the current implementation, reproduced here
 * as a single shared edgeSoftness, matching that exactly — a sphere
 * region CANNOT reproduce this anisotropic shape, which is why this
 * exists as its own region type rather than a sphere-region parameter).
 *
 * Operates in the LOCAL (tangent, bitangent, normal) frame supplied by
 * the caller's own mapper stage — this region does not know about
 * surfaces, gradients, or SDFs itself; it only tests two already-computed
 * local coordinates (tangentialR, along-normal depth) against two radii.
 * This keeps InfluenceRegion representation-agnostic, per HSEG's own
 * separation of Mapper (coordinate transform) from InfluenceRegion
 * (participation test) — the mapper is what turns a world point into
 * (localX, localY, localZ) before this region ever sees it.
 *
 * @param {number} tangentialRadius  regionSize, in embedNode's naming.
 * @param {number} depth
 * @param {number} [edgeSoftness=0.25]  Fraction of EACH radius (shared
 *   between both axes, matching embedNode's current single-slider
 *   behavior) over which weight feathers.
 */
export function createDiscDepthRegion({ tangentialRadius, depth, edgeSoftness = 0.25 }) {
  const safeSoftness = _clamp01(edgeSoftness);
  const innerR = tangentialRadius * (1 - safeSoftness);
  const innerD = depth * (1 - safeSoftness);

  return {
    kind: 'discDepth',
    // Structural parameters, echoed for HSEGCompiler.normalize() — see
    // createSphereRegion's identical comment above. Purely descriptive.
    parameters: { tangentialRadius, depth, edgeSoftness: safeSoftness },
    // point here is expected to already be in LOCAL (localX, localY,
    // localZ) form — see the doc comment above on mapper/region separation.
    test(localPoint) {
      const tangentialR = Math.sqrt(localPoint.x * localPoint.x + localPoint.y * localPoint.y);
      const absDepth = Math.abs(localPoint.z);
      if (tangentialR >= tangentialRadius || absDepth >= depth) {
        return { active: false, weight: 0 };
      }
      let wT = 1;
      if (tangentialR > innerR) {
        const t = (tangentialR - innerR) / Math.max(tangentialRadius - innerR, 1e-9);
        wT = 1 - _smoothstep(0, 1, t);
      }
      let wD = 1;
      if (absDepth > innerD) {
        const t = (absDepth - innerD) / Math.max(depth - innerD, 1e-9);
        wD = 1 - _smoothstep(0, 1, t);
      }
      return { active: true, weight: wT * wD };
    },
    bounds() {
      // Conservative — a box enclosing the full disc×depth extent, in
      // the SAME local coordinate space test() expects. A caller mapping
      // this back to world space is responsible for that transform;
      // matches this region's own local-frame test() contract.
      return {
        minX: -tangentialRadius, minY: -tangentialRadius, minZ: -depth,
        maxX: tangentialRadius, maxY: tangentialRadius, maxZ: depth,
      };
    },
  };
}

/**
 * Axis-aligned box region — named directly in the HSEG proposal's
 * influence-volume list. Feathers inward from each face independently
 * over `softness` fraction of the box's own half-extent on that axis.
 */
export function createBoxRegion({ center, halfExtent, softness = 0.25 }) {
  const safeSoftness = _clamp01(softness);
  return {
    kind: 'box',
    // Structural parameters, echoed for HSEGCompiler.normalize() — see
    // createSphereRegion's identical comment above. Purely descriptive.
    parameters: { center, halfExtent, softness: safeSoftness },
    test(point) {
      const dx = Math.abs(point.x - center.x), dy = Math.abs(point.y - center.y), dz = Math.abs(point.z - center.z);
      if (dx >= halfExtent.x || dy >= halfExtent.y || dz >= halfExtent.z) {
        return { active: false, weight: 0 };
      }
      const axisWeight = (d, half) => {
        const inner = half * (1 - safeSoftness);
        if (d <= inner) return 1;
        const t = (d - inner) / Math.max(half - inner, 1e-9);
        return 1 - _smoothstep(0, 1, t);
      };
      const weight = axisWeight(dx, halfExtent.x) * axisWeight(dy, halfExtent.y) * axisWeight(dz, halfExtent.z);
      return { active: true, weight };
    },
    bounds() {
      return {
        minX: center.x - halfExtent.x, minY: center.y - halfExtent.y, minZ: center.z - halfExtent.z,
        maxX: center.x + halfExtent.x, maxY: center.y + halfExtent.y, maxZ: center.z + halfExtent.z,
      };
    },
  };
}

/**
 * Conservative axis-aligned bounds for any region — "may overestimate,
 * never exclude relevant geometry" per the HSEG spec. Delegates to the
 * region's own bounds() (every region type above provides one); a region
 * without a bounds() method is treated as unbounded (infinite box) rather
 * than throwing — an honest "we don't know, assume everywhere" default,
 * never a silently wrong finite guess.
 */
export function boundsOf(region) {
  if (typeof region.bounds === 'function') return region.bounds();
  return {
    minX: -Infinity, minY: -Infinity, minZ: -Infinity,
    maxX: Infinity, maxY: Infinity, maxZ: Infinity,
  };
}

/**
 * Universal (always-active, full-weight) region — the InfluenceRegion
 * counterpart to GeometryNode's identity mapper. Used where a child must
 * participate at EVERY query point unconditionally, because gating isn't
 * this construction's job — e.g. a periodic-fold wrapper node (see
 * periodicFoldGeometry.js), whose "region" isn't a spatial gate at all:
 * the fold itself already reduces every point to its representative tile
 * before the wrapped geometry ever sees it, so there is nothing left for
 * a region to filter.
 *
 * kind:'universal' / parameters:{} are real, stable structural content —
 * not an opaque placeholder — so HSEGCompiler.normalize() records this
 * region honestly rather than falling back to an untagged/opaque region
 * key (see HSEGCompiler.js's _regionKey / _normalizeRegion, which treat
 * parameters===null as "not yet declared" and key it uniquely per node
 * path; parameters:{} here is a deliberate, positive declaration of "no
 * parameters, by design" instead).
 */
export function createUniversalRegion() {
  return {
    kind: 'universal',
    parameters: {},
    source: null,
    test() { return { active: true, weight: 1 }; },
    bounds() {
      return {
        minX: -Infinity, minY: -Infinity, minZ: -Infinity,
        maxX: Infinity, maxY: Infinity, maxZ: Infinity,
      };
    },
  };
}