// src/hseg/HSEGCompiler.js
//
// HSEG Compiler — Stage 1 (normalize) + Stage 2a (differential-order
// analysis). Converts a LIVE GeometryNode tree into the HSEG Intermediate
// Representation (IR) — plain, comparable, fingerprintable data with NO
// function references in semantic position. See the HSEG Compilation &
// Materialization scope doc, Sections 2-4, for the full IR contract this
// implements.
//
// SCOPE OF THIS FILE, THIS PASS: normalize() (complete) + the
// DIFFERENTIAL-ORDER sub-pass of analyze() (analyzeDifferential, this
// pass). The remaining analyze() sub-passes — dependency classification,
// bounds propagation, CSE identity keys — and fingerprint() are NOT built
// yet, per the doc's own "prove the smallest piece first" sequencing.
// GLSLEvaluator.js is not touched by this file at all.
//
// WHY MOST REAL TREES NORMALIZE TO 'opaque' TODAY: GeometryNode.js's
// geometry/mapper/blendOperator are plain closures with no runtime-
// inspectable semantic content. normalize() can only recover structured
// {kind,parameters} data for a field when the construction site opted in
// via createGeometryNode's optional `semantic` parameter, or when the
// function IS one of GeometryNode.js's own recognized defaults (identity
// mapper, linear blend — both recognized via a primitive marker property,
// not reference equality or toString(), since this app runs two
// independent JS module graphs at once: the webpack bundle, and, in
// browser-console test scripts, a native-ESM graph via dynamic import()).
// Every real production geometry/mapper closure (embedNode's host
// adapters and projection mappers) is untagged as of this writing, so
// those normalize to 'opaque' — the documented, intended degradation
// path (Section 3), not a bug here.

/** {kind:'opaque', ref} — the universal fallback for any semantic field
 *  with no attached tag. `ref` is retained (not dropped) so a caller that
 *  explicitly wants to fall back to direct evaluation still can — per the
 *  doc's own language: "honestly opaque everywhere downstream," not
 *  "silently discarded." */
function _opaque(ref) {
  return { kind: 'opaque', ref };
}

/** Normalize the geometry field given its live function and an optional
 *  {kind,parameters} tag from createGeometryNode's `semantic` spec field.
 *  No default-recognition case exists for geometry (unlike mapper/
 *  blendOperator) — there is no single well-known default geometry
 *  function to pattern-match against. */
function _normalizeSemanticField(fn, tag) {
  if (tag && typeof tag.kind === 'string') {
    return { kind: tag.kind, parameters: tag.parameters ?? {} };
  }
  return _opaque(fn);
}

/**
 * Recognize GeometryNode's own default identity mapper via a primitive
 * MARKER PROPERTY set directly on that function object in GeometryNode.js
 * — see this file's header and GeometryNode.js's own comment for the
 * dual-module-graph rationale. Narrow and explicit: only THIS one default
 * is recognized this way.
 */
function _isDefaultIdentityMapper(fn) {
  return typeof fn === 'function' && fn.__hsegDefaultMapperKind === 'identity';
}

/** Normalize the mapper field — tag-or-default-recognition-or-opaque. */
function _normalizeMapper(fn, tag) {
  if (tag && typeof tag.kind === 'string') {
    return { kind: tag.kind, parameters: tag.parameters ?? {} };
  }
  if (_isDefaultIdentityMapper(fn)) {
    return { kind: 'identity', parameters: {} };
  }
  return _opaque(fn);
}

/**
 * Recognize GeometryNode's own default linear blendOperator via a
 * primitive MARKER PROPERTY — see this file's header for the dual-
 * module-graph rationale (this is the corrected, final form after two
 * earlier approaches — toString() comparison, then reference equality —
 * both broke against this codebase's actual runtime).
 */
function _isDefaultLinearBlend(fn) {
  return typeof fn === 'function' && fn.__hsegDefaultBlendKind === 'linear';
}

/** Normalize the blendOperator field — tag-or-default-recognition-or-opaque. */
function _normalizeBlendOperator(fn, tag) {
  if (tag && typeof tag.kind === 'string') {
    return { kind: tag.kind, parameters: tag.parameters ?? {} };
  }
  if (_isDefaultLinearBlend(fn)) {
    return { kind: 'linear', parameters: {} };
  }
  return _opaque(fn);
}

/**
 * Normalize a region (the {node, region} pair's region half).
 *
 * `.kind` — every region object in this codebase already carries this,
 *   tagged or not.
 * `.parameters` — present when the constructor tagged it; `null` when
 *   absent. `null` means "not yet declared," never a lie about a value
 *   that doesn't exist.
 * `.source` — present ONLY on regions that legitimately depend on
 *   externally-owned, independently-mutable state (the two production
 *   guest-projection regions); `null` for regions with no such
 *   dependency. Passed through UNRESOLVED — resolving a dependency's
 *   current state is analyze()'s job, not normalize()'s.
 * `.bounds` — from InfluenceRegion.boundsOf's contract; `null` = honestly
 *   unbounded/unreported, never guessed.
 */
function _normalizeRegion(region) {
  if (!region || typeof region.test !== 'function') {
    throw new Error('HSEGCompiler.normalize: encountered a child pair with an invalid region — missing .test().');
  }
  return {
    kind: region.kind ?? 'opaque',
    parameters: region.parameters ?? null,
    source: region.source ?? null,
    bounds: typeof region.bounds === 'function' ? region.bounds() : null,
  };
}

/**
 * Normalize one live GeometryNode (and, recursively, its children) into
 * IR. Pure function — never mutates the input tree, never evaluates any
 * geometry/region.
 *
 * @param {object} node   A GeometryNode from createGeometryNode().
 * @param {number} [depth=0]
 * @returns {object} IR node. `differentialRequirement` is left `null`
 *   here (filled in by analyzeDifferential(), below). Root-level `bounds`
 *   is likewise `null` (a later sub-pass's job) — only each CHILD's
 *   region carries a bounds value at this stage.
 */
export function normalize(node, depth = 0) {
  if (!node || node._isGeometryNode !== true) {
    throw new Error('HSEGCompiler.normalize: expected a node created by createGeometryNode.');
  }

  const geometry = _normalizeSemanticField(node.geometry, node.semantic?.geometry);
  const mapper = _normalizeMapper(node.mapper, node.semantic?.mapper);
  const blendOperator = _normalizeBlendOperator(node.blendOperator, node.semantic?.blendOperator);

  const children = node.children.map(({ node: childNode, region }, i) => {
    if (!childNode || childNode._isGeometryNode !== true) {
      throw new Error(`HSEGCompiler.normalize: children[${i}].node is not a valid GeometryNode.`);
    }
    return {
      node: normalize(childNode, depth + 1),
      region: _normalizeRegion(region),
    };
  });

  return {
    geometry,
    mapper,
    blendOperator,
    children,
    bounds: null,
    differentialRequirement: null,
    depth,
    maxDepth: node.maxDepth,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// ── analyze(): differential-order sub-pass ──────────────────────────────
// ═══════════════════════════════════════════════════════════════════════
//
// J⁰ = distance only. J¹ = distance + gradient (normal/tangent space).
// J² = + Hessian (curvature) — NOT modeled numerically below; V1 targets
// J⁰/J¹ only in actual GLSL emission (per the scope doc's own stated
// target), so no table entry below declares order 2 yet. Numeric
// constants exist so J² can slot in later without renaming anything.
const J0 = 0, J1 = 1, J2 = 2;

/**
 * Compiler-owned static semantic table — per "Decisions, now settled" #1
 * in the scope doc: field-demand contracts live HERE, not as a per-
 * primitive interface in the geometry modules. Declares, for each
 * RECOGNIZED geometry `kind`, the differential order that geometry's
 * compiled distance field can supply to something reading its normal/
 * gradient from outside it. Absence from this table (including 'opaque'
 * and any future kind this table hasn't been updated to know about) means
 * NOT a declared capability — see _availableOrderFor's boundary handling.
 */
export const GEOMETRY_AVAILABLE_ORDER = {
  sphere: J1, box: J1, cylinder: J1, capsule: J1, torus: J1, cone: J1, plane: J1,
  // 'numericSDF' — a DIFFERENT, weaker, but sufficient claim than the
  // analytic-primitive kinds above: NOT "this is a known closed-form
  // shape," only "this is a valid, callable SDF function, therefore
  // numerically differentiable to J2 via finite-difference sampling."
  // This is a TRUE, general fact about ANY constructed SDF in this
  // codebase (buildAdaptiveFrameField/computeShapeOperator2x2 already
  // rely on exactly this, with zero knowledge of the host's specific
  // geometric kind) — an explicit, narrowly-scoped semantic contract,
  // not a relaxation of "opaque is a boundary." Applied ONLY where a
  // construction site deliberately tags it (see guestProjectionGeometry.js
  // / maskGuestProjectionGeometry.js / multiGuestEmbedGeometry.js's root
  // construction) — an untagged opaque geometry elsewhere in the tree
  // remains correctly blocked at J0.
  numericSDF: J2,
};

/**
 * Compiler-owned static table for MAPPER kinds — declares, for each
 * recognized mapper `kind`, the differential order that mapper REQUIRES
 * from its own parent's geometry to do its coordinate transform. 'embedding'
 * matches the EmbeddingMapper contract already documented in
 * GeometryMapper.js (reads: ['point','normal','host']) — included here as
 * a real, already-named contract, not a speculative addition, even though
 * no construction site tags a real mapper with it yet. 'identity' requires
 * nothing (J⁰), since it passes the point through unchanged.
 */
export const MAPPER_REQUIRED_ORDER = {
  identity: J0,
  // CORRECTED: J1 -> J2. Sag correction genuinely needs Hessian-level
  // (curvature) data, not merely a normal — see MAPPER_FIELD_DEMANDS'
  // matching comment above for the full rationale.
  embedding: J2,
  // A periodic fold (periodicFoldGeometry.js) is a pure coordinate remap
  // derived from lattice parameters and the point itself — it reads
  // nothing from the parent geometry's gradient or curvature. Unlike
  // 'embedding' (J2), this can sit under ANY geometry kind, including
  // opaque ones, with zero differential-order conflict, ever — it
  // requires only J0 from whatever it wraps.
  periodicFold: J0,
};

/** availableOrder + boundary status for one geometry kind. THE JUDGMENT
 *  CALL, as settled: an unrecognized/opaque kind is NEVER assumed to
 *  provide J¹ — it is a differential-capability boundary, defaulting to
 *  J⁰, unless this table (the "explicit semantic contract") declares
 *  otherwise for that kind. */
function _availableOrderFor(kind) {
  const known = Object.prototype.hasOwnProperty.call(GEOMETRY_AVAILABLE_ORDER, kind);
  return { availableOrder: known ? GEOMETRY_AVAILABLE_ORDER[kind] : J0, boundary: !known };
}

/** requiredOrder contribution for one mapper kind. Symmetric with
 *  _availableOrderFor: an unrecognized/opaque mapper kind defaults to
 *  requiring J⁰ (the MINIMAL assumption), not a worst-case J¹ — assuming
 *  worst-case for every untagged mapper (nearly all of them today) would
 *  make this pass maximally noisy against every real tree in this
 *  codebase, which is not honest caution, it's noise that teaches people
 *  to ignore the diagnostic. */
function _requiredOrderFor(kind) {
  return Object.prototype.hasOwnProperty.call(MAPPER_REQUIRED_ORDER, kind) ? MAPPER_REQUIRED_ORDER[kind] : J0;
}

/**
 * Differential-order sub-pass. Takes an already-normalize()'d IR tree and
 * returns a NEW tree (never mutates the input) with, per node:
 *
 *   differentialRequirement — max(0, requiredOrderFor(child.mapper.kind))
 *     over this node's IMMEDIATE children. See SCOPE LIMITATION below.
 *   differentialCapability  — { availableOrder, boundary } for THIS
 *     node's own geometry.
 *   differentialConflicts   — [] normally; one entry per child whose
 *     mapper requires MORE than this node's own geometry can supply.
 *
 * SCOPE LIMITATION, explicitly not implemented in this pass: this
 * implements ONE-HOP propagation only — a node's requirement reflects its
 * IMMEDIATE children's mapper kinds, checked against that node's own
 * geometry, not a further fact propagated from grandchildren through an
 * intermediate order-preserving mapper. The doc's "propagated upward
 * through mappers" language could be read as wanting the latter (multi-
 * hop); implementing that correctly needs each mapper kind to declare a
 * pass-through-vs-absorbs rule, and no mapper kind besides 'identity'
 * exists yet to make that distinction meaningful. Flagged explicitly
 * rather than silently narrowed.
 *
 * @throws {Error} if any node has an unsatisfiable requirement — collects
 *   EVERY conflict in the tree before throwing one aggregate error,
 *   rather than fail-fast on the first, per the doc's "compile-time
 *   error, not a silent fallback" mandate for exactly this situation.
 */
export function analyzeDifferential(irNode) {
  // Distinguishing an IR node from a raw (un-normalized) GeometryNode
  // requires checking SHAPE, not just presence: both object types have
  // properties named geometry/mapper/children, but a raw GeometryNode's
  // geometry/mapper are FUNCTIONS, while an IR node's are always
  // {kind: <string>, ...} objects produced by normalize(). Checking only
  // "does node.geometry exist" (an earlier version of this guard) passes
  // for BOTH shapes and therefore rejects neither — this checks the one
  // fact that's actually different between them.
  const hasIRShapedField = (f) => f && typeof f === 'object' && typeof f.kind === 'string';
  if (
    !irNode || typeof irNode !== 'object' ||
    !Array.isArray(irNode.children) ||
    !hasIRShapedField(irNode.geometry) ||
    !hasIRShapedField(irNode.mapper) ||
    !hasIRShapedField(irNode.blendOperator)
  ) {
    throw new Error(
      'HSEGCompiler.analyzeDifferential: expected an IR node (output of normalize()) — got something whose ' +
      'geometry/mapper/blendOperator are not {kind,...} objects. If you have a live GeometryNode, call ' +
      'normalize() on it first.'
    );
  }

  const allConflicts = [];

  function visit(node, path) {
    const { availableOrder, boundary } = _availableOrderFor(node.geometry.kind);

    const analyzedChildren = node.children.map((childPair, i) => {
      const childPath = `${path}.children[${i}]`;
      const analyzedChildNode = visit(childPair.node, childPath);
      const childRequirement = _requiredOrderFor(analyzedChildNode.mapper.kind);
      return { region: childPair.region, node: analyzedChildNode, childRequirement, childPath };
    });

    let requiredOrder = 0;
    const conflicts = [];
    analyzedChildren.forEach(({ node: childNode, childRequirement, childPath }) => {
      requiredOrder = Math.max(requiredOrder, childRequirement);
      if (childRequirement > availableOrder) {
        const conflict = {
          path: childPath,
          childMapperKind: childNode.mapper.kind,
          required: childRequirement,
          available: availableOrder,
          message:
            `${childPath}: mapper kind '${childNode.mapper.kind}' requires differential order ${childRequirement}, ` +
            `but parent (${path})'s geometry (kind '${node.geometry.kind}'${boundary ? ', BOUNDARY — unrecognized/opaque, capped at J0' : ''}) ` +
            `can only supply order ${availableOrder}.`,
        };
        conflicts.push(conflict);
        allConflicts.push(conflict);
      }
    });

    return {
      ...node,
      children: analyzedChildren.map(({ region, node: childNode }) => ({ region, node: childNode })),
      differentialRequirement: requiredOrder,
      differentialCapability: { availableOrder, boundary },
      differentialConflicts: conflicts,
    };
  }

  const result = visit(irNode, 'root');

  if (allConflicts.length > 0) {
    const summary = allConflicts.map(c => `  - ${c.message}`).join('\n');
    throw new Error(
      `HSEGCompiler.analyzeDifferential: ${allConflicts.length} unsatisfiable differential-order ` +
      `requirement(s) found — a compile-time error per the scope doc's own mandate ("requiring J1 fed ` +
      `only J0 input is a compile-time error, not a silent fallback"), not something this pass silently ` +
      `works around:\n${summary}`
    );
  }

  return result;
} 

// ═══════════════════════════════════════════════════════════════════════
// ── analyze(): dependency classification sub-pass ───────────────────────
// ═══════════════════════════════════════════════════════════════════════
//
// Classifies, per node, WHERE each piece of data this node's computation
// depends on actually lives and who owns its mutation — per the scope
// doc's Section 5 corrected three-way split, and per the explicit rule
// settled for this pass: classification follows OWNERSHIP/MUTATION
// SEMANTICS, never merely "is this value needed to evaluate the node."
//
//   structural   — declared BY this construction, for itself; changing it
//                  requires a graph/construction edit. Tagged .parameters
//                  on geometry/mapper/blendOperator, and region.parameters.
//   runtime      — [] in V1, ALWAYS. See the dedicated note below — this
//                  is a deliberate, explicit non-answer, not an omission.
//   external     — owned by something else, independently mutable without
//                  any edit to THIS construction: a region.source pointing
//                  at another node/region, or an opaque geometry/mapper/
//                  blendOperator ref (Section 3: an opaque function
//                  "carries no guarantee about what it closes over," so it
//                  MUST be treated as an external dependency, never
//                  silently structural).
//
// THIS PASS REPORTS, IT NEVER THROWS. An external dependency is a normal,
// expected semantic fact about most real compositions (the scope doc's
// own running example — a sphere with an externally-animated mask — is
// not an error case, it's the reason the two-fingerprint split in Section
// 6 exists at all). This is a deliberate, explicit contrast with
// analyzeDifferential's throw-on-conflict behavior: a differential-order
// mismatch is a correctness failure (the compiled math would be wrong);
// an external dependency is just information fingerprint() needs later.
// Nothing here resolves what a dependency's CURRENT VALUE is — that is
// fingerprint()'s job, not this one. This pass only records WHICH
// dependencies exist and HOW to find them, verbatim, losslessly.
//
// RUNTIME PARAMETERS REMAIN EXPLICITLY EMPTY IN V1, ON PURPOSE: the
// normalized IR currently has no semantic fact anywhere that says "this
// tagged parameter is runtime (a slider-driven value)" vs "this one is
// structural (fixed at construction)" — every tagged {kind, parameters}
// object is undifferentiated data. Guessing this from a parameter's name,
// its JS value type, or any UI convention would be exactly the kind of
// invented classification this whole compiler design has been correcting
// away from (see the earlier corrections to region.parameters itself,
// which existed for the identical reason: derived-looking data is not
// automatically the right bucket just because it "looks" like one).
// Runtime-vs-structural classification must eventually originate AT THE
// TAGGING/CONSTRUCTION BOUNDARY (a construction site declaring, per
// parameter, which bucket it belongs in) — that tagging convention does
// not exist yet, so V1 honestly reports [] rather than fabricate an
// answer nothing in the IR actually supports.

/**
 * Collect the structural parameters + external dependencies for ONE
 * node's own semantic fields (geometry/mapper/blendOperator) — does NOT
 * descend into children; that's analyzeDependencies' job, one level up.
 */
function _classifyOwnFields(irNode) {
  const structuralParameters = {};
  const externalDependencies = [];

  const classifyField = (fieldName, field) => {
    if (field.kind === 'opaque') {
      externalDependencies.push({ kind: 'opaqueFunction', field: fieldName, ref: field.ref });
    } else {
      structuralParameters[fieldName] = { kind: field.kind, parameters: field.parameters };
    }
  };

  classifyField('geometry', irNode.geometry);
  classifyField('mapper', irNode.mapper);
  classifyField('blendOperator', irNode.blendOperator);

  return { structuralParameters, externalDependencies };
}

/**
 * Classify ONE child pair's region — structural parameters go into the
 * PARENT's structuralParameters under a `children[i].region` key (the
 * region belongs to the edge between parent and child, not to the child
 * node itself, matching GeometryNode.js's own {node,region} pair model);
 * external dependencies (region.source) are reported as their own entry,
 * carrying the FULL source descriptor verbatim — per the explicit
 * instruction not to flatten this into bare ids. Does NOT interpret or
 * re-derive anything from region.source beyond reading its .type to pick
 * the outer `kind` label (`surfaceRegion` vs `upstreamNode`) — the
 * descriptor's own shape is preserved exactly as normalize() produced it.
 */
function _classifyRegion(region, childPath) {
  const structuralParameters = {};
  const externalDependencies = [];

  if (region.parameters !== null) {
    structuralParameters[`${childPath}.region`] = region.parameters;
  }

  if (region.source !== null) {
    const kind = region.source.type === 'surfaceRegion' ? 'surfaceRegion'
      : region.source.type === 'upstreamNode' ? 'upstreamNode'
      : region.source.type; // forward-compatible: an unrecognized future source.type still gets reported, under its own literal type name, rather than silently dropped
    externalDependencies.push({ kind, field: `${childPath}.region`, source: region.source });
  }

  return { structuralParameters, externalDependencies };
}

/**
 * Dependency-classification sub-pass. Takes an IR tree — normalize()'d,
 * and optionally already run through analyzeDifferential() (this pass
 * does not require or use differentialRequirement/differentialCapability/
 * differentialConflicts, so it works on either) — and returns a NEW tree
 * (never mutates the input) with, per node:
 *
 *   structuralParameters — flat object, keyed by field name
 *     ('geometry'/'mapper'/'blendOperator') and, for each child, by
 *     `children[i].region` — values are the tagged {kind,parameters} (or
 *     bare region.parameters) this node/edge declared for itself.
 *   externalDependencies — array of { kind, field, ...} entries, one per
 *     opaque semantic field on THIS node and one per non-null
 *     region.source on each of this node's OWN child edges. See the
 *     entry shapes documented above. NEVER deduplicated across entries —
 *     two entries that happen to reference the same hostNodeId are NOT
 *     assumed semantically identical merely because an id matches; that
 *     judgment, if ever made, belongs to a later canonicalization/
 *     fingerprinting step with its own explicit rule for it, not to this
 *     pass by omission.
 *   runtimeParameters — [] always, in V1. See the module-level note above.
 *
 * @throws {Error} only on malformed input (not an IR node) — reusing the
 *   same shape-based guard as analyzeDifferential, for the identical
 *   reason: presence-only checks pass for both a raw GeometryNode and a
 *   real IR node, so the guard must check that geometry/mapper/
 *   blendOperator are {kind,...} objects, not functions.
 */
export function analyzeDependencies(irNode) {
  const hasIRShapedField = (f) => f && typeof f === 'object' && typeof f.kind === 'string';
  if (
    !irNode || typeof irNode !== 'object' ||
    !Array.isArray(irNode.children) ||
    !hasIRShapedField(irNode.geometry) ||
    !hasIRShapedField(irNode.mapper) ||
    !hasIRShapedField(irNode.blendOperator)
  ) {
    throw new Error(
      'HSEGCompiler.analyzeDependencies: expected an IR node (output of normalize()) — got something whose ' +
      'geometry/mapper/blendOperator are not {kind,...} objects. If you have a live GeometryNode, call ' +
      'normalize() on it first.'
    );
  }

  function visit(node, path) {
    const own = _classifyOwnFields(node);
    const structuralParameters = { ...own.structuralParameters };
    const externalDependencies = [...own.externalDependencies];

    const analyzedChildren = node.children.map((childPair, i) => {
      const childPath = `${path}.children[${i}]`;
      const regionClassification = _classifyRegion(childPair.region, childPath);
      Object.assign(structuralParameters, regionClassification.structuralParameters);
      externalDependencies.push(...regionClassification.externalDependencies);

      return { region: childPair.region, node: visit(childPair.node, childPath) };
    });

    return {
      ...node,
      children: analyzedChildren,
      structuralParameters,
      runtimeParameters: [], // ALWAYS empty in V1 — see module-level note; not computed per-node because there is nothing to compute yet
      externalDependencies,
    };
  }

  return visit(irNode, 'root');
}

// ═══════════════════════════════════════════════════════════════════════
// ── analyze(): influence-bounds propagation sub-pass ────────────────────
// ═══════════════════════════════════════════════════════════════════════
//
// Establishes, per node, a PROVEN CONSERVATIVE bound on where this node's
// own subtree can make the compiled field differ from doing nothing — per
// Section 8's invariant: "A propagated bound must contain every point at
// which the corresponding compiled field may differ from its parent/
// background value."
//
// THREE STATES, KEPT DISTINCT — never collapsed, even though today's
// normalized IR represents two of them with the same raw `null`:
//   finite    — a proven conservative finite enclosure (a real box).
//   unknown   — cannot establish a safe enclosure (insufficient info).
//   unbounded — EXPLICITLY known to have no finite enclosure (a region
//               whose own bounds() reported an infinite extent).
// InfluenceRegion.boundsOf's OWN contract conflates "no bounds() method
// implemented" with "unbounded" (it falls back to an infinite box when a
// region has no bounds() at all). normalize(), however, does NOT call
// boundsOf() — it reads region.bounds directly and stores raw `null` when
// no bounds() method exists (see _normalizeRegion above). So in THIS IR,
// `region.bounds === null` means "not reported," which THIS pass treats
// as UNKNOWN, never UNBOUNDED — an absence of data is not proof of
// infinite extent. This is a deliberate distinction this pass adds on top
// of normalize()'s more conflated raw representation, not a restatement
// of it.
//
// SCOPE: influence bounds only — "where can this subtree affect the
// field" — derived exclusively from region.bounds (already given, in
// THIS node's own local coordinate frame, by InfluenceRegion.boundsOf's
// contract). Deliberately does NOT infer INTRINSIC geometry bounds
// ("where does this primitive itself exist") — that requires this pass
// to understand per-kind geometry parameter schemas, a distinct future
// capability, not introduced here. A leaf (zero children) therefore
// reports `unknown`, ALWAYS — not a claim of infinite extent, but an
// honest "this pass has nothing new to contribute." If a leaf sits
// behind a finite region, that bound already lives on the EDGE above the
// leaf (the parent's children[i].region.bounds) and needs no restating
// at the leaf itself.
//
// MAPPER POLICY: in the CURRENT evaluator, a node's own children are
// gated (region.test) in THIS node's local frame BEFORE any mapper is
// applied — see GeometryNode.js's evaluateGeometryNode:
// _resolveActiveChildren(node, point) runs on the pre-mapped point, and
// child.mapper(point) only runs afterward, when descending into an
// already-active child. So region.bounds, as reported for a parent->
// child edge, is ALREADY correctly framed for direct use by the parent —
// no transform through that child's mapper is mathematically REQUIRED
// for what this pass computes today. Nonetheless, per the settled
// policy, this pass explicitly degrades a child's contribution to
// `unknown` whenever that child's own mapper.kind is not 'identity' — a
// deliberate, CONSERVATIVE choice (can only make a bound less precise,
// never wrongly optimistic), consistent with this compiler's broader
// "uncharacterized transformation = boundary, not an assumption"
// philosophy, and it keeps this pass ready for a future refinement
// (combining a child's own deeper bounds back through an inverse-mapper
// transform) without revisiting this policy later. The FULL mapper-
// bounds capability contract (affine/nonlinear/opaque dispatch) is NOT
// built here, per explicit instruction — only the two cases needed now:
// identity passthrough, everything else unknown.

/** Rank for lattice combination — higher rank "wins": finite(0) 
 *  unknown(1) < unbounded(2), matching the settled combination table
 *  exactly (any unknown poisons finite to unknown; any unbounded poisons
 *  everything to unbounded). Expressed as data (a rank order) rather
 *  than scattered conditionals, per the request to keep this a small
 *  explicit lattice function. */
const _BOUNDS_RANK = { finite: 0, unknown: 1, unbounded: 2 };

/**
 * Classify one raw region.bounds value (as stored in the IR by
 * normalize(), OR a raw {minX,...,maxZ}/null value read directly from a
 * region object) into {state, box}. See module note above for why `null`
 * maps to 'unknown', never 'unbounded'.
 *
 * EXPORTED as deriveRegionBounds — this is the narrow shared primitive:
 * the SAME semantic region -> conservative bounds derivation used both by
 * analyzeBounds()'s per-node propagation below AND by any external
 * caller (e.g. GLSL codegen) that needs a single region's own bounds
 * WITHOUT constructing a full HSEG tree or running the whole analyze()
 * pipeline just to extract one fact. There is exactly one implementation
 * of this derivation — analyzeBounds() calls this same function, it does
 * not reimplement it.
 */
export function deriveRegionBounds(rawBounds) {
  if (rawBounds === null) {
    return { state: 'unknown', box: null };
  }
  const coords = [rawBounds.minX, rawBounds.minY, rawBounds.minZ, rawBounds.maxX, rawBounds.maxY, rawBounds.maxZ];
  if (coords.some(c => !isFinite(c))) {
    return { state: 'unbounded', box: null };
  }
  return { state: 'finite', box: { ...rawBounds } };
}

/** Pairwise lattice combination of two {state, box} bounds, per the
 *  settled table. */
function _combineBounds(a, b) {
  const rankA = _BOUNDS_RANK[a.state], rankB = _BOUNDS_RANK[b.state];
  if (rankA !== rankB) return rankA > rankB ? a : b; // higher rank (less certain) always wins
  if (a.state === 'finite') {
    return {
      state: 'finite',
      box: {
        minX: Math.min(a.box.minX, b.box.minX), minY: Math.min(a.box.minY, b.box.minY), minZ: Math.min(a.box.minZ, b.box.minZ),
        maxX: Math.max(a.box.maxX, b.box.maxX), maxY: Math.max(a.box.maxY, b.box.maxY), maxZ: Math.max(a.box.maxZ, b.box.maxZ),
      },
    };
  }
  return a; // both unknown, or both unbounded — box is null either way
}

/**
 * Mapper bounds capability — per-kind rule for whether an incoming
 * (already-classified) bound survives through a child's mapper.
 *
 * 'identity'  — passthrough, unconditionally (the mapper does not move
 *   points at all).
 *
 * 'embedding' — NOT "transform this bound through the mapper's own
 *   geometry" (no general conservative rule for that exists — a
 *   tangent-frame projection is nonlinear and host-curvature-dependent;
 *   see Section 8's own caution against naively transforming corners).
 *   Instead: IF the tag's parameters declare a well-formed finite
 *   `domain` box, the mapper is PROVABLY INERT outside it (region.test()
 *   gates on the identical compact-support fact before the mapper ever
 *   runs — see guestProjectionGeometry.js's isWithinKernelSupport), so an
 *   already-known incoming bound cannot be further invalidated by
 *   anything the mapper computes for points it's never even evaluated
 *   on. This is a genuinely different, WEAKER, and fully provable claim
 *   than "I can bound the transformed shape" — it never asserts anything
 *   about the mapper's OUTPUT geometry, only that its restriction to a
 *   known domain doesn't shrink what's already known. When parameters
 *   carry no such domain (every current real construction — no
 *   construction site tags this today), the honest result is 'unknown',
 *   exactly per the instruction that unknown is legitimate when the
 *   representation doesn't contain enough information, not a reason to
 *   withhold the capability itself.
 *
 * Any OTHER kind (including 'opaque') — unknown, unconditionally. No
 * contract exists to reason about.
 */
function _applyMapperBoundsPolicy(mapperField, incomingBounds, childOwnBounds) {
  if (mapperField.kind === 'identity') {
    return incomingBounds;
  }
  if (mapperField.kind === 'embedding') {
    const domain = mapperField.parameters?.domain;
    const isWellFormedBox = domain && typeof domain === 'object' &&
      ['minX', 'minY', 'minZ', 'maxX', 'maxY', 'maxZ'].every(k => typeof domain[k] === 'number' && isFinite(domain[k]));
    if (isWellFormedBox) {
      return incomingBounds; // mapper provably inert outside its own declared domain — see doc comment above
    }
    return { state: 'unknown', box: null };
  }
  if (mapperField.kind === 'periodicFold') {
    const p = mapperField.parameters || {};
    // Infinite tiling: the folded child can be reached from literally any
    // point in world space that maps to an active cell — this is
    // genuinely UNBOUNDED, not merely unknown. There IS a defined fact
    // here (no finite enclosure exists), distinct from "we don't have
    // enough information" — see this file's own three-state bounds
    // convention (finite/unknown/unbounded) in the module header above.
    if ((p.extent ?? 'infinite') !== 'finite') {
      return { state: 'unbounded', box: null };
    }
    // Finite extent: CORRECTED to combine the tile-array envelope with
    // childOwnBounds (the folded host's OWN recursively-computed bounds
    // — i.e. whatever its guests' regions already established, one
    // level down), NOT incomingBounds (the gating region on the edge
    // INTO this fold, which for the standard universal-region wrapper —
    // see periodicFoldGeometry.js — is unconditionally active and
    // therefore always reports the infinite box; using it here would be
    // asking "can we enter?" when the real question is "what's inside?").
    // If the wrapped subtree contributes nothing finite (no guests, or
    // guests whose own bounds are themselves unknown/unbounded), the
    // honest answer is 'unknown' — a fabricated finite box from tiling
    // parameters alone, with nothing bounded confirmed inside them,
    // would violate this file's own never-guess discipline.
    if (!childOwnBounds || childOwnBounds.state !== 'finite') {
      return { state: 'unknown', box: null };
    }
    const halfX = (Math.max(Math.round(p.countX ?? 3), 1) / 2) * (p.periodX ?? 3);
    const halfY = (Math.max(Math.round(p.countY ?? 3), 1) / 2) * (p.periodY ?? 3);
    const halfZ = (Math.max(Math.round(p.countZ ?? 1), 1) / 2) * (p.periodZ ?? 3);
    const b = childOwnBounds.box;
    return {
      state: 'finite',
      box: {
        minX: (p.offsetX ?? 0) - halfX + b.minX, maxX: (p.offsetX ?? 0) + halfX + b.maxX,
        minY: (p.offsetY ?? 0) - halfY + b.minY, maxY: (p.offsetY ?? 0) + halfY + b.maxY,
        minZ: -halfZ + b.minZ, maxZ: halfZ + b.maxZ,
      },
    };
  }
  return { state: 'unknown', box: null };
}

/**
 * Influence-bounds propagation sub-pass. Takes an IR tree — normalize()'d,
 * independent of whether analyzeDifferential()/analyzeDependencies() have
 * also run — and returns a NEW tree (never mutates the input) with, per
 * node:
 *
 *   bounds — { state: 'finite'|'unknown'|'unbounded', box: {...}|null },
 *     this node's own aggregate influence footprint, in THIS node's own
 *     local coordinate frame. Overwrites normalize()'s placeholder `null`.
 *
 * Each non-leaf child pair additionally carries:
 *   children[i].effectiveBounds — the post-mapper-policy classification
 *     of THAT child's own region.bounds, exactly as it contributed to
 *     this node's union. Exposed for transparency/debugging.
 *
 * @throws {Error} only on malformed input — same shape-based guard as the
 *   other analyze() sub-passes.
 */
export function analyzeBounds(irNode) {
  const hasIRShapedField = (f) => f && typeof f === 'object' && typeof f.kind === 'string';
  if (
    !irNode || typeof irNode !== 'object' ||
    !Array.isArray(irNode.children) ||
    !hasIRShapedField(irNode.geometry) ||
    !hasIRShapedField(irNode.mapper) ||
    !hasIRShapedField(irNode.blendOperator)
  ) {
    throw new Error(
      'HSEGCompiler.analyzeBounds: expected an IR node (output of normalize()) — got something whose ' +
      'geometry/mapper/blendOperator are not {kind,...} objects. If you have a live GeometryNode, call ' +
      'normalize() on it first.'
    );
  }

  function visit(node) {
    const analyzedChildren = node.children.map((childPair) => ({
      region: childPair.region,
      node: visit(childPair.node),
    }));

    if (analyzedChildren.length === 0) {
      // Leaf: no children to derive a bound from, no primitive-intrinsic
      // bound invented — see module scope note. NOT a claim of infinite
      // extent; genuinely "nothing to contribute."
      return { ...node, children: analyzedChildren, bounds: { state: 'unknown', box: null } };
    }

    const withEffectiveBounds = analyzedChildren.map(({ region, node: childNode }) => {
      const regionClassification = deriveRegionBounds(region.bounds);
      // childNode.bounds (already computed by the recursive visit() call
      // just above) is the ONLY place a mapper kind like 'periodicFold'
      // can learn what's actually inside the wrapped subtree — the
      // gating region (regionClassification) tells you whether you may
      // enter at all, not what you'd find once inside. See
      // _applyMapperBoundsPolicy's own periodicFold branch for why this
      // distinction is load-bearing.
      const effectiveBounds = _applyMapperBoundsPolicy(childNode.mapper, regionClassification, childNode.bounds);
      return { region, node: childNode, effectiveBounds };
    });

    const combined = withEffectiveBounds.map(c => c.effectiveBounds).reduce(_combineBounds);

    return { ...node, children: withEffectiveBounds, bounds: combined };
  }

  return visit(irNode);
}

// ═══════════════════════════════════════════════════════════════════════
// ── analyze(): CSE identity sub-pass ────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════
//
// Establishes IDENTITY FACTS a later backend can consume for common-
// subexpression elimination — per Section 9. This pass performs NO
// optimization, NO rewriting, NO code generation, and NO evaluation. It
// only answers "which things are the same computation," and reports.
//
// TWO DISTINCT LEVELS, deliberately kept as SEPARATE structures rather
// than one overloaded key:
//
//   1. SUBTREE IDENTITY — "these two constructions are the same."
//      A canonical key over a node's entire structure: its own semantic
//      kinds + parameters, plus its children's subtree keys in ARRAY
//      ORDER (order is semantically load-bearing — it's the left-to-right
//      fold order — so [A,B] and [B,A] are correctly NOT the same key).
//
//   2. SEMANTIC VALUE IDENTITY — "these two constructions need the same
//      intermediate geometric value." A canonical key per DEMANDED FIELD,
//      carrying the semantic mapper chain through which that field is
//      reached: two siblings both reading the host's normal BEFORE any
//      mapper share `host:normal@` and may be computed once; the same
//      field read THROUGH different mapper chains
//      (`host:normal@embedding` vs `host:normal@someOtherKind`) are
//      genuinely different values and must not be shared.
//
// RELATIONSHIP TO analyzeDifferential — adjacent but NOT the same
// question, and deliberately not merged: differential analysis answers
// "what ORDER of derivative information is required/available" (a
// capability/order fact, J0/J1); this pass answers "WHICH semantic
// geometric values are the same computation" (a field-identity fact).
// 'requires order 1' tells you a gradient is needed somewhere; it does
// not tell you the demanded value is the host's normal rather than its
// tangent. Hence the separate field-demand table below.
//
// OPAQUE TERMINATES EQUIVALENCE, ALWAYS. An opaque geometry/mapper/
// blendOperator carries no guarantee about what it closes over (Section
// 3), so two opaque things are NEVER assumed equivalent to each other —
// not even two references to the literally same function object, since
// that function's captured scope can differ between constructions and
// nothing in the IR proves otherwise. Every opaque field therefore
// receives a UNIQUE, deliberately non-matching key. This is the same
// honesty rule the other sub-passes apply (opaque => boundary, not
// assumption), expressed as "no sharing" rather than "no capability."
//
// REPORTS, NEVER THROWS (except on malformed input) — a CSE opportunity,
// or the absence of one, is information, never a correctness constraint.

/**
 * Compiler-owned field-demand table — the authoritative declaration of
 * WHICH semantic geometric values each recognized MAPPER kind reads from
 * its host, per "Decisions, now settled" #1 (field-demand contracts live
 * in the compiler, not as a per-primitive interface in geometry modules).
 *
 * Only kinds with an ESTABLISHED semantic contract are declared here.
 * Both current entries are transcribed from contracts that already exist
 * in src/utils/GeometryMapper.js, not invented for this table:
 *   - 'embedding' — EmbeddingMapper.contract() declares
 *     reads: ['point','normal','host'], writes: ['point'].
 *   - 'identity'  — reads nothing about the surface; it passes the query
 *     point through unchanged (see GeometryNode.js's _identityMapper).
 * A kind absent from this table (including 'opaque' and any future kind
 * this table has not been updated to know about) has NO declared field
 * demands — see _fieldDemandsFor, which reports that honestly rather
 * than assuming an empty demand set means "demands nothing."
 */
export const MAPPER_FIELD_DEMANDS = {
  identity: { reads: [], writes: ['point'] },
  // CORRECTED: 'curvature' added to reads — the embedding mapper's real
  // implementation (guestProjectionGeometry.js / maskGuestProjectionGeometry.js)
  // consumes per-frame Sxx/Sxy/Syy for sag correction, which is Hessian-
  // level (J2) information, not merely a normal (J1). See
  // MAPPER_REQUIRED_ORDER (already declared separately, below in this
  // file) for the corresponding required-order correction.
  embedding: { reads: ['point', 'normal', 'host', 'curvature'], writes: ['point'] },
  // periodicFoldGeometry.js's fold reads only the raw query point and its
  // own (structural, already-tagged) lattice parameters — no surface
  // information at all.
  periodicFold: { reads: [], writes: ['point'] },
};

/**
 * Field demands for one mapper kind. Returns {declared, reads}:
 *   declared:false — this kind has no entry in the authoritative table,
 *     so the compiler does not know what it reads. NOT the same as
 *     "reads nothing" — an undeclared kind could read anything, so no
 *     semantic-value sharing is ever derived from it.
 */
function _fieldDemandsFor(kind) {
  if (Object.prototype.hasOwnProperty.call(MAPPER_FIELD_DEMANDS, kind)) {
    return { declared: true, reads: MAPPER_FIELD_DEMANDS[kind].reads };
  }
  return { declared: false, reads: [] };
}

/** Stable, order-insensitive-at-the-value-level serialization of a
 *  parameters object — sorts keys so two semantically identical parameter
 *  sets written in different key orders produce the same string. Nested
 *  objects are handled recursively; this is identity serialization, not
 *  display formatting. */
function _canonicalizeParameters(params) {
  if (params === null || params === undefined) return 'null';
  if (typeof params !== 'object') return JSON.stringify(params);
  if (Array.isArray(params)) return `[${params.map(_canonicalizeParameters).join(',')}]`;
  const keys = Object.keys(params).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${_canonicalizeParameters(params[k])}`).join(',')}}`;
}

let _opaqueKeyCounter = 0;
/** A guaranteed-unique key for an opaque field — see module note on why
 *  opaque never shares, not even with an identical function reference. */
function _uniqueOpaqueKey(fieldName) {
  return `opaque#${fieldName}#${++_opaqueKeyCounter}`;
}

/** Canonical key fragment for one semantic field (geometry / mapper /
 *  blendOperator). Opaque => unique, non-matching. */
function _fieldKey(fieldName, field) {
  if (field.kind === 'opaque') return _uniqueOpaqueKey(fieldName);
  return `${field.kind}(${_canonicalizeParameters(field.parameters)})`;
}

/** Canonical key fragment for a region — same opaque rule. A region's
 *  `source` (an external dependency descriptor) is deliberately INCLUDED
 *  in the key: two regions reading DIFFERENT upstream nodes/regions are
 *  not the same region, even with identical parameters. */
function _regionKey(region, index) {
  if (region.kind === 'opaque' || region.parameters === null) {
    return _uniqueOpaqueKey(`region[${index}]`);
  }
  const sourcePart = region.source === null ? 'none' : _canonicalizeParameters(region.source);
  return `${region.kind}(${_canonicalizeParameters(region.parameters)})@${sourcePart}`;
}

/**
 * Build the semantic mapper CHAIN for a path — an array of mapper kinds
 * from root down to (and including) the current node's own mapper. Opaque
 * mappers terminate semantic equivalence: once an opaque mapper appears
 * anywhere in the chain, the chain is marked broken and no semantic-value
 * identity below it can be shared with anything (not even another chain
 * that happens to contain an opaque mapper at the same position).
 */
function _extendChain(parentChain, mapperField) {
  if (parentChain.broken) return { parts: parentChain.parts, broken: true, brokenKey: parentChain.brokenKey };
  if (mapperField.kind === 'opaque') {
    return { parts: parentChain.parts, broken: true, brokenKey: _uniqueOpaqueKey('mapperChain') };
  }
  return {
    parts: [...parentChain.parts, `${mapperField.kind}(${_canonicalizeParameters(mapperField.parameters)})`],
    broken: false,
    brokenKey: null,
  };
}

/** Serialize a mapper chain for use inside a semantic-value key. */
function _chainKey(chain) {
  if (chain.broken) return chain.brokenKey;
  return chain.parts.join('>');
}

/**
 * CSE identity sub-pass. Takes an IR tree — normalize()'d, independent of
 * whether the other analyze() sub-passes have run — and returns a NEW
 * tree (never mutates the input) with, per node:
 *
 *   subtreeIdentity — { key, opaqueTerminated } — canonical structural
 *     key for this entire subtree. Two separately-constructed but
 *     semantically identical subtrees produce the SAME key. Any opaque
 *     field anywhere in the subtree makes the key unique (and sets
 *     opaqueTerminated), since equivalence cannot be established.
 *   semanticValues — array of { key, field, mapperChain, declared } — one
 *     entry per field this node's own mapper declares it reads. Two nodes
 *     anywhere in the tree with the SAME key genuinely demand the same
 *     intermediate value and may share one computation. An undeclared
 *     (or opaque) mapper kind yields entries with declared:false and a
 *     unique key, never shared.
 *
 * Plus, on the returned root only:
 *   cseReport — {
 *     subtreeClasses: [{ key, nodePaths: [...] }, ...],   // 2+ members = shareable
 *     semanticValueClasses: [{ key, field, nodePaths: [...] }, ...],
 *   } — the equivalence classes, collected across the whole tree. Classes
 *   with a single member are still reported (they're honest facts, and a
 *   backend may want them); a consumer interested only in actual sharing
 *   opportunities filters for length > 1.
 *
 * @throws {Error} only on malformed input — same shape-based guard as the
 *   other analyze() sub-passes.
 */
export function analyzeCSE(irNode) {
  const hasIRShapedField = (f) => f && typeof f === 'object' && typeof f.kind === 'string';
  if (
    !irNode || typeof irNode !== 'object' ||
    !Array.isArray(irNode.children) ||
    !hasIRShapedField(irNode.geometry) ||
    !hasIRShapedField(irNode.mapper) ||
    !hasIRShapedField(irNode.blendOperator)
  ) {
    throw new Error(
      'HSEGCompiler.analyzeCSE: expected an IR node (output of normalize()) — got something whose ' +
      'geometry/mapper/blendOperator are not {kind,...} objects. If you have a live GeometryNode, call ' +
      'normalize() on it first.'
    );
  }

  const subtreeClasses = new Map();       // key -> [nodePath, ...]
  const semanticValueClasses = new Map(); // key -> { field, nodePaths: [...] }

  function visit(node, path, parentChain) {
    const chain = _extendChain(parentChain, node.mapper);

    // ── Semantic value identities for THIS node's own mapper demands ──
    const demands = _fieldDemandsFor(node.mapper.kind);
    const semanticValues = demands.reads.map((fieldName) => {
      // A demanded field read through a BROKEN (opaque-containing) chain
      // can never be shared — see module note.
      const key = chain.broken
        ? `${fieldName}@${chain.brokenKey}`
        : `host:${fieldName}@${_chainKey(chain)}`;
      return { key, field: fieldName, mapperChain: chain.broken ? null : [...chain.parts], declared: true };
    });
    if (!demands.declared) {
      // Undeclared/opaque mapper kind — record the FACT that we cannot
      // know its demands, rather than silently reporting an empty list
      // that would read as "demands nothing."
      semanticValues.push({
        key: _uniqueOpaqueKey(`undeclaredMapperDemands@${path}`),
        field: null,
        mapperChain: null,
        declared: false,
      });
    }
    semanticValues.forEach(({ key, field }) => {
      if (!semanticValueClasses.has(key)) semanticValueClasses.set(key, { field, nodePaths: [] });
      semanticValueClasses.get(key).nodePaths.push(path);
    });

    // ── Children first (their subtree keys feed this node's own) ──
    const analyzedChildren = node.children.map((childPair, i) => ({
      region: childPair.region,
      regionKeyFragment: _regionKey(childPair.region, i),
      node: visit(childPair.node, `${path}.children[${i}]`, chain),
    }));

    // ── Subtree identity ──
    const geometryKey = _fieldKey('geometry', node.geometry);
    const mapperKey = _fieldKey('mapper', node.mapper);
    const blendKey = _fieldKey('blendOperator', node.blendOperator);
    const childrenKey = analyzedChildren
      .map(c => `${c.regionKeyFragment}=>${c.node.subtreeIdentity.key}`)
      .join('|'); // ARRAY ORDER preserved — [A,B] and [B,A] correctly differ
    const opaqueTerminated =
      node.geometry.kind === 'opaque' ||
      node.mapper.kind === 'opaque' ||
      node.blendOperator.kind === 'opaque' ||
      analyzedChildren.some(c => c.node.subtreeIdentity.opaqueTerminated || c.regionKeyFragment.startsWith('opaque#'));
    const subtreeKey = `g:${geometryKey};m:${mapperKey};b:${blendKey};c:[${childrenKey}]`;

    if (!subtreeClasses.has(subtreeKey)) subtreeClasses.set(subtreeKey, []);
    subtreeClasses.get(subtreeKey).push(path);

    return {
      ...node,
      children: analyzedChildren.map(({ region, node: childNode }) => ({ region, node: childNode })),
      subtreeIdentity: { key: subtreeKey, opaqueTerminated },
      semanticValues,
    };
  }

  const result = visit(irNode, 'root', { parts: [], broken: false, brokenKey: null });

  return {
    ...result,
    cseReport: {
      subtreeClasses: [...subtreeClasses.entries()].map(([key, nodePaths]) => ({ key, nodePaths })),
      semanticValueClasses: [...semanticValueClasses.entries()].map(([key, v]) => ({ key, field: v.field, nodePaths: v.nodePaths })),
    },
  };
}