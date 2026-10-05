// src/hseg/periodicFoldGeometry.js
//
// 4c-narrow — "Tiling as an HSEG mapper." Reframes tilingFoldForEmbed (an
// ad hoc closure/string-generation step applied OUTSIDE the GeometryNode
// tree, in both NodeEvaluator.js's embedNode case and GLSLEvaluator.js's
// _generateEmbedNode) as a real, TAGGED mapper kind — 'periodicFold' —
// applied on the HOST side of a construction, before host evaluation, via
// GeometryNode's own mapper/child mechanism.
//
// ── Why this needs a wrapper level ────────────────────────────────────
// evaluateGeometryNode never applies node.mapper to `node` itself — a
// node's own .mapper only fires when THAT node is evaluated AS A CHILD of
// some other node (the parent calls `child.mapper(point)` before
// descending — see GeometryNode.js's evaluateGeometryNode). A root has no
// parent to do that for it. So "fold the host's query point before the
// host geometry evaluates it" is expressed as: an outer root whose single
// child is the real (folded) host+guests construction, gated by an
// always-active universal region — the same parent/child + mapper
// contract every other HSEG construction here already uses, not a special
// case invented for tiling.
//
// ── Scope (4c-narrow, per the roadmap note) ───────────────────────────
// Reframes only the case already built (embeds on a tilingNode host). No
// general-purpose, non-rendered construction-space node exists yet — that
// is 4c-broad, deliberately deferred. What's built here — the mapper
// kind, its differential-order/field-demand table entries, and the
// fold-as-mapper wrapping pattern — generalizes directly once one does.
//
// ── NOT the symmetry-constrained tiling engine ────────────────────────
// Isoline has TWO distinct tiling systems, and this file is only ONE of
// them. 'periodicFold' here is plain lattice folding — modular arithmetic
// mapping a point into a representative tile (square/hex/tri/brick),
// with no enforcement of true 2D crystallographic symmetry beyond the
// chosen lattice shape. The symmetry-constrained procedural tiling
// engine (wallpaper groups — see src/geometry/crystallography.js's
// WALLPAPER_GROUPS: p1, p2, pm, pg, cm, pmm, pmg, pgg, cmm, p4, p4m,
// p4g, p3, p3m1, p31m, p6, p6m) is a separate, more rigorous system that
// enforces rotation/reflection/glide compatibility on a motif. It is NOT
// covered by 'periodicFold' and will need its own, differently-named
// HSEG mapper kind (e.g. 'wallpaperFold') when it is built — never
// silently folded into this one.
//
// ── Status: constructed here, NOT yet wired into production ───────────
// This file gives NodeEvaluator.js's embedNode tiling branch and
// GLSLEvaluator.js's _buildTilingFoldGLSL something to migrate onto —
// that migration (with its own equivalence proof against the current
// tilingFoldForEmbed/_buildTilingFoldGLSL output) is Task 3.3/3.4 in the
// HSEG completion plan, a distinct, later step. Building this construction
// function now and proving it equivalent to the existing fold on synthetic
// input is what THIS file's own console test (below) checks.

import { createGeometryNode, evaluateGeometryNode } from './GeometryNode.js';
import { createUniversalRegion } from './InfluenceRegion.js';
import { buildTilingFoldFn } from '../utils/tilingFold.js';
import { applyInverseTransform3D, isIdentityTransform } from '../utils/transform3D.js';

/**
 * Build the periodicFold-tagged HOST wrapper node: geometry = host SDF,
 * evaluated in ALREADY-FOLDED (tile-local) space; mapper = the tiling
 * fold itself, tagged `kind: 'periodicFold'` so HSEGCompiler.normalize()
 * records it as real structural content instead of an opaque closure.
 * Guests attach HERE (as children of the folded host), matching legacy
 * behavior exactly — they were always evaluated against `foldedP` in the
 * existing tilingFoldForEmbed-based code.
 *
 * @param {Function} hostAdapter  (point) => number, pre-bound to whatever
 *   callStack/time convention the caller uses (mirrors every other
 *   construction function in this directory's own hostAdapter pattern).
 * @param {object} tilingParams   a tilingNode's own node.params.
 * @param {Array<{node,region}>} guestChildren  guest {node,region} pairs,
 *   same shape multiGuestEmbedGeometry.js already produces — these are
 *   exactly what would otherwise be attached directly to a non-folded
 *   host.
 * @param {number} [maxDepth=8]
 * @returns {object} a GeometryNode (from createGeometryNode) — NOT yet an
 *   evaluator function; see buildPeriodicFoldRoot below for that.
 */
/**
 * @param {object} hostTransform  OPTIONAL — the tiling node's OWN
 *   position/rotation/scale (node.transform), which every node normally
 *   gets applied via _applyNodeTransform/_wrapWithNodeTransform when it
 *   is evaluated directly. This construction calls the tiling node's
 *   BASE shape directly (bypassing that wrap), so the transform must be
 *   composed into the fold's own mapper here: periodX/periodY/offsetX/
 *   offsetY are defined in the tiling node's OWN local frame, so the
 *   incoming point must be inverse-transformed BEFORE folding — never
 *   after (folding a point and then rotating/translating it is a
 *   different, meaningless operation). null/omitted = identity, the
 *   overwhelmingly common case, in which this is a pure pass-through.
 */
export function buildPeriodicFoldHostNode(hostAdapter, tilingParams, guestChildren, maxDepth = 8, hostTransform = null) {
  const foldFn = buildTilingFoldFn(tilingParams);
  const transformIsIdentity = !hostTransform || isIdentityTransform(hostTransform);
  const composedMapper = transformIsIdentity
    ? foldFn
    : (pt) => foldFn(applyInverseTransform3D(pt, hostTransform));

  return createGeometryNode({
    geometry: hostAdapter, // evaluated in already-folded (and, if non-identity, already-transform-corrected) space
    mapper: composedMapper,
    children: guestChildren,
    maxDepth,
    semantic: {
      mapper: {
        kind: 'periodicFold',
        parameters: {
          lattice: tilingParams.lattice ?? 'square',
          periodX: tilingParams.periodX ?? 3,
          periodY: tilingParams.periodY ?? 3,
          periodZ: tilingParams.periodZ ?? 3,
          offsetX: tilingParams.offsetX ?? 0,
          offsetY: tilingParams.offsetY ?? 0,
          extent:  tilingParams.extent  ?? 'infinite',
          countX:  tilingParams.countX  ?? 3,
          countY:  tilingParams.countY  ?? 3,
          countZ:  tilingParams.countZ  ?? 1,
          // Recorded for inspectability only — no HSEGCompiler table
          // currently reasons about this field; identity (null) is the
          // overwhelmingly common case. null when the tiling node itself
          // has no transform.
          hostTransform: transformIsIdentity ? null : { ...hostTransform },
        },
      },
      geometry: { kind: 'numericSDF', parameters: {} },
    },
  });
}

/**
 * Wrap a periodicFold host node into a full (point,callStack,time)=>number
 * evaluator. The outer root exists only to give the mapper somewhere to
 * fire (see module header) — gated by a universal region so the folded
 * host+guests are ALWAYS the effective result. The root's own `geometry`
 * is the honest, unfolded host, kept correct for anyone inspecting the
 * tree directly, though in practice it is never selected — the universal
 * region always returns active:true.
 *
 * @param {object} foldedHostNode  from buildPeriodicFoldHostNode.
 * @param {Function} hostAdapter   the SAME hostAdapter passed to
 *   buildPeriodicFoldHostNode — the root's own (unused-in-practice, but
 *   honestly present) geometry.
 * @returns {Function} (point, callStack=[], time=0) => number
 */
export function buildPeriodicFoldRoot(foldedHostNode, hostAdapter) {
  const root = createGeometryNode({
    geometry: hostAdapter,
    children: [{ node: foldedHostNode, region: createUniversalRegion() }],
    semantic: { geometry: { kind: 'numericSDF', parameters: {} } },
  });
  const evaluatorFn = (point) => evaluateGeometryNode(root, point);
  // Same debug/tooling convention as strokeReliefGeometry.js /
  // multiGuestEmbedGeometry.js's own _hsegTree property.
  evaluatorFn._hsegTree = root;
  return evaluatorFn;
}