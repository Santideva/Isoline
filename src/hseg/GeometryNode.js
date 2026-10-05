// src/hseg/GeometryNode.js
//
// ── Purpose ──────────────────────────────────────────────────────────────
// HSEG Core (Isoline roadmap Tier 2.1) — a deterministic, recursive
// geometry-composition node: geometry + coordinate mapping + influence
// region + blend operator + true sibling children.
//
// ── Relationship to embedNode (READ BEFORE MODIFYING) ────────────────────
// This module is being built as a MIGRATION TARGET, not a parallel
// abstraction — see the roadmap decision: "If HSEG is never adopted by
// the existing system, it is mostly an elegant parallel abstraction with
// little practical value." The eventual plan (Steps 2-6, not this file):
//   1. A standalone equivalence harness proves THIS module reproduces
//      embedNode's current CPU semantics exactly.
//   2. Only once that holds, embedNode becomes a thin adapter that
//      constructs a GeometryNode and delegates to it — the special-purpose
//      embedding machinery currently duplicated in NodeEvaluator.js and
//      GLSLEvaluator.js is retired in favor of ONE implementation here.
// This file's evaluation semantics are therefore not designed in the
// abstract — they are shaped, from the start, to be able to express
// exactly what embedNode's real evaluator does today: a hard region
// gate, a SOFT per-child weight (not just a binary blend), and
// short-circuited (never-evaluated) children outside their region. See
// InfluenceRegion.js's own header for the two-output {active,weight}
// contract this depends on.
//
// ── Sibling ordering (explicit, deliberate scope for Core) ───────────────
// Multiple active children combine via a LEFT-TO-RIGHT FOLD over
// node.children, in array order — sibling order matters when weights
// overlap, exactly as it would for any left-fold union chain. A future
// priority/z-order scheme is NOT built here, but the fold is deliberately
// structured so one could be added later by inserting a reordering/
// filtering step before the fold (see _resolveActiveChildren) — no
// change to the fold itself, no new API surface exposed now.
//
// ── Per-child influence regions (NOT a shared node-level region) ────────
// Each entry in node.children is a {node, region} PAIR, not a bare
// GeometryNode. This is deliberate: the HSEG proposal's own example tree
// (Cube → [Logo, Screw Hole]) has TWO children with GENUINELY DIFFERENT
// influence shapes on the SAME parent — a single shared region on the
// parent cannot express that. There is NO default/fallback region; a
// pair without one is a construction error, not a silently-applied
// always-active default — matching this codebase's consistent house
// style of never guessing a default where an explicit choice is possible
// (see e.g. crystallography.js's mandatory explicit tolerance).
//
// ── RegionRegistry (reused, never duplicated) ─────────────────────────────
// GeometryNode does NOT cache anything itself. An influenceRegion that is
// expensive to construct (e.g. derived from a live tangent-frame field)
// is expected to be built via RegionRegistry.getOrCompute(...) by the
// CALLER assembling the node graph — exactly how embedNode's evaluator
// already caches frame fields today. This file stays pure and stateless.
//
// ── Explicitly deferred (see HSEG spec's own list) ────────────────────────
// GLSL compilation, new coordinate-provider abstractions beyond adapting
// existing tangent-frame logic, topology/symmetry coupling, an authoring
// layer. None of that is this file's concern.
// ─────────────────────────────────────────────────────────────────────────

const _identityMapper = (point) => point;
// Marker property — lets HSEGCompiler.js recognize "this node uses the
// untouched default identity mapper" via a primitive string check, same
// rationale as DEFAULT_LINEAR_BLEND_OPERATOR's marker below: this app
// runs TWO independent JS module graphs at once (the webpack bundle, and,
// in browser-console test scripts, a native-ESM graph via dynamic
// import()), so neither `fn === _identityMapper` nor
// Function.prototype.toString() comparison is reliable across that
// boundary — a primitive property value survives both.
_identityMapper.__hsegDefaultMapperKind = 'identity';

/**
 * The exact function GeometryNode uses as blendOperator's default when a
 * construction site doesn't supply its own. Exported for direct use by
 * any construction site that wants to explicitly pass the default rather
 * than omitting the param. HSEGCompiler.js recognizes an untouched
 * default blendOperator via the MARKER PROPERTY set below
 * (__hsegDefaultBlendKind), not via reference equality against this
 * export and not via Function.prototype.toString() comparison — both
 * were tried first and are NOT reliable in this codebase's actual
 * runtime: (1) toString()-based recognition breaks because
 * babel-loader/@babel/preset-env, with no browserslist target
 * configured, transpiles arrow functions to regular function
 * expressions, changing their source text at build time; (2) reference-
 * equality-based recognition breaks because this app runs TWO
 * independent JS module graphs simultaneously — the webpack bundle, and,
 * in browser-console test scripts, a native-ESM graph created by
 * `await import('/src/...')`, which bypasses webpack entirely — so a
 * function built in one graph is never === a constant imported from the
 * other, even though both are the unmodified default. A primitive marker
 * property has neither failure mode.
 */
export const DEFAULT_LINEAR_BLEND_OPERATOR = (hostValue, childValue, weight) => hostValue + (childValue - hostValue) * weight;
DEFAULT_LINEAR_BLEND_OPERATOR.__hsegDefaultBlendKind = 'linear';
/**
 * @param {object} spec
 * @param {Function} spec.geometry        point => number. A leaf SDF, or
 *   itself the result of evaluating another GeometryNode — recursion is
 *   plain function composition, nothing HSEG-specific required of a child
 *   geometry beyond being point=>number.
 * @param {Function} [spec.mapper]        (point) => point'. Coordinate
 *   transform applied to the query point BEFORE it is handed to a CHILD's
 *   influenceRegion.test() and geometry. Defaults to identity. This is
 *   the seam GeometryMapper.js's EmbeddingMapper contract fills.
 * @param {object} spec.influenceRegion   Only required if this node HAS
 *   children — see InfluenceRegion.js. Irrelevant for a pure leaf node
 *   with no children (there is nothing to gate).
 * @param {Function} [spec.blendOperator] (hostValue, childValue, weight)
 *   => number. Defaults to a weight-aware linear blend:
 *   hostValue + (childValue - hostValue) * weight — exactly embedNode's
 *   own `embedded * w + dHost * (1 - w)` shape (mixed to hostValue when
 *   weight=0, fully childValue when weight=1). A caller reproducing
 *   embedNode's ACTUAL union/difference combine (weightedRUnion etc.)
 *   passes its own blendOperator that reads `weight` and blends toward
 *   that combine result instead of raw childValue — see the equivalence
 *   harness (Step 2) for a concrete example.
 * @param {GeometryNode[]} [spec.children=[]]  True siblings — each
 *   evaluated independently against the SAME point in THIS node's own
 *   local space (i.e. after this node's OWN mapper has already been
 *   applied by whichever parent invoked this node, not by the child
 *   loop below — a child's mapper is its OWN, applied per-child).
 * @param {number} [spec.maxDepth=8]  EXPLICIT depth ceiling — never an
 *   implicit call-stack limit. Required to have a sane default so a
 *   node built without thinking about depth still terminates.
 * @param {string} [spec.id]  Optional — for RegionRegistry attachment by
 *   the caller; unused internally by this file.
 */
export function createGeometryNode(spec) {
  const {
    geometry,
    mapper = _identityMapper,
    blendOperator = DEFAULT_LINEAR_BLEND_OPERATOR,
    children = [],
    maxDepth = 8,
    id = null,
    // OPTIONAL, purely descriptive — never read by evaluateGeometryNode,
    // never affects evaluation. Lets a construction site declare what
    // math its geometry/mapper/blendOperator closures actually perform,
    // for HSEGCompiler.normalize() to read later. Each, if present, is
    // {kind: string, parameters: object}. Absent = the compiler treats
    // that field as opaque (see HSEGCompiler.js's normalize()).
    semantic = null, // { geometry?: {kind,parameters}, mapper?: {...}, blendOperator?: {...} }
  } = spec;

  if (typeof geometry !== 'function') {
    throw new Error('createGeometryNode: spec.geometry must be a function (point) => number.');
  }
  if ('influenceRegion' in spec) {
    throw new Error(
      'createGeometryNode: spec.influenceRegion (a single region shared by ALL children) has been ' +
      'removed — each child now carries its OWN region. Pass children as [{node, region}, ...] instead.'
    );
  }

  children.forEach((pair, i) => {
    if (!pair || typeof pair !== 'object' || !pair.node || !pair.region) {
      throw new Error(
        `createGeometryNode: children[${i}] must be a {node, region} pair — got ${JSON.stringify(pair)}. ` +
        'There is no default region; every child must specify its own explicitly (e.g. an always-active ' +
        'region if no gating is actually desired).'
      );
    }
    if (pair.node._isGeometryNode !== true) {
      throw new Error(`createGeometryNode: children[${i}].node must be a GeometryNode created by createGeometryNode.`);
    }
    if (typeof pair.region.test !== 'function') {
      throw new Error(`createGeometryNode: children[${i}].region must have a .test(point) method — see InfluenceRegion.js.`);
    }
  });

  return { geometry, mapper, blendOperator, children, maxDepth, id, _isGeometryNode: true, semantic };
}

/**
 * Resolve which of a node's children actually participate at this query
 * point, and with what weight — the ONE step a future sibling-priority
 * scheme would insert into (reordering or filtering this list), without
 * touching the fold in evaluateGeometryNode itself. Today this is a
 * plain filter+map: EACH child pair's OWN region is tested independently
 * against the point in the CURRENT node's local space (region tests
 * always happen in the space the child's mapper has not yet been applied
 * to, matching embedNode's real "gate first, then map" order) — two
 * siblings can have completely different region shapes and neither
 * affects the other's test. Result list preserves node.children's own
 * array order.
 */
function _resolveActiveChildren(node, pointInThisNodeSpace) {
  const active = [];
  for (const pair of node.children) {
    const { active: isActive, weight } = pair.region.test(pointInThisNodeSpace);
    if (isActive) active.push({ child: pair.node, weight });
  }
  return active;
}

/**
 * Recursively evaluate a GeometryNode at a point.
 *
 * @param {object} node    from createGeometryNode
 * @param {{x,y,z}} point   in THIS node's own local coordinate space
 *   (i.e. already mapped by whichever ancestor's mapper led here — this
 *   function does NOT apply node.mapper to point; node.mapper is applied
 *   BY THE PARENT when descending INTO a child, see the recursive call
 *   below for where a child's own mapper is actually used).
 * @param {number} [depth=0]  Current recursion depth — callers normally
 *   omit this; it is threaded automatically by recursive calls.
 * @returns {number}
 */
export function evaluateGeometryNode(node, point, depth = 0) {
  if (!node || node._isGeometryNode !== true) {
    throw new Error('evaluateGeometryNode: expected a node created by createGeometryNode.');
  }

  const hostValue = node.geometry(point);

  // Explicit depth ceiling — never an implicit call-stack limit. Depth
  // exhaustion means "stop descending," not "throw" — a partially-deep
  // evaluation (host geometry only, no further children) is a well-
  // defined, deterministic result, not an error state.
  if (depth >= node.maxDepth || node.children.length === 0) {
    return hostValue;
  }

  const activeChildren = _resolveActiveChildren(node, point);
  if (activeChildren.length === 0) return hostValue; // the real short-circuit — no child geometry evaluated at all

  // Left-to-right fold, in array order — see module header for the
  // deliberate scope of this rule and the deferred priority-ordering seam.
  let result = hostValue;
  for (const { child, weight } of activeChildren) {
    const mappedPoint = child.mapper(point);
    const childValue = evaluateGeometryNode(child, mappedPoint, depth + 1);
    result = node.blendOperator(result, childValue, weight);
  }
  return result;
}