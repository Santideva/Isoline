// src/hseg/fingerprint.js
//
// HSEG Compiler — fingerprint(). Determines WHAT a construction IS
// (compilation/semantic identity) and, separately, WHETHER a particular
// materialized instance of it is still current (dependency/materialization
// identity). See the HSEG Compilation & Materialization scope doc,
// Section 6, and the settled recommendations this file implements:
//
//   fingerprint(ir)                                — pure, graph-agnostic.
//   computeDependencyFingerprint(ir, resolveExternalState) — separate
//     operation; the CALLER injects resolveExternalState because only the
//     caller (eventually: Macro) knows the live graph.
//
// Core principle: fingerprint() determines WHAT the construction is; the
// injected dependency resolver determines WHETHER this particular
// materialized instance is still current. These are never conflated into
// one function or one hash.
//
// SCOPE OF THIS FILE: fingerprinting only. Macro (the frozen-artifact
// data shape) and Import (opaque-leaf ingestion) are NOT built here —
// this file exists to give both of those a sound identity primitive to
// build on later, per the settled sequencing. No further abstraction is
// added speculatively; if a future opaque operation needs cross-session
// semantic identity, that is an explicit, separate, later mechanism —
// not something this file invents now.
//
// RELATIONSHIP TO analyzeCSE's subtreeIdentity — DELIBERATELY INDEPENDENT,
// not reused. analyzeCSE's opaque handling (_uniqueOpaqueKey) increments a
// module-level counter on every call, by design: CSE asks "is this the
// same object right now, in this one analysis pass," so two separate
// analyzeCSE() calls on the identical tree correctly produce DIFFERENT
// opaque keys (nothing should be assumed shareable across independent
// passes). fingerprint() needs the OPPOSITE property — the SAME
// construction, fingerprinted at two different times, MUST produce the
// SAME compilation fingerprint, or "is this shader still valid" is
// meaningless. Hence this file's own WeakMap-based opaque identity
// (stable for a function's actual lifetime, not per-call) rather than any
// reuse of analyzeCSE's counter.
//
// WHAT NEVER ENTERS THE COMPILATION FINGERPRINT, per Section 6 and the
// settled recommendations:
//   - runtime parameters (captured separately, only in the DEPENDENCY
//     fingerprint, and only when explicitly passed by the caller)
//   - external dependency current state (same — dependency fingerprint only)
//   - timestamps, provenance, derived caches
//   - anything analyzeDifferential/analyzeBounds/analyzeCSE computed —
//     differentialRequirement, differentialCapability, bounds,
//     subtreeIdentity, semanticValues, cseReport are all DERIVED FACTS
//     about the construction, not part of what makes two constructions
//     the same construction. A tree fingerprinted before vs. after
//     running any/all of those sub-passes MUST produce an identical
//     compilation fingerprint — proven by a dedicated test.

/** Per-realm stable identity for opaque function references. A function
 *  object gets the SAME id every time this module encounters it again
 *  (stable for its actual JS lifetime), but that id is NEVER assumed
 *  meaningful across a page reload, a different module graph instance
 *  (see this project's own prior dual-module-graph lessons), or any
 *  future JS realm — every opaque entry using this map is marked
 *  sessionOnly:true in its output for exactly that reason. */
const _opaqueFunctionIds = new WeakMap();
let _opaqueFunctionIdCounter = 0;

function _stableOpaqueId(fn) {
  if (!_opaqueFunctionIds.has(fn)) {
    _opaqueFunctionIds.set(fn, ++_opaqueFunctionIdCounter);
  }
  return _opaqueFunctionIds.get(fn);
}

/** Stable, key-sorted serialization of a plain JSON-compatible value —
 *  used for canonicalizing `parameters` objects so key order never
 *  affects the resulting fingerprint. */
function _canonicalize(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(_canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${_canonicalize(value[k])}`).join(',')}}`;
}

/** Canonical fragment for one semantic field (geometry / mapper /
 *  blendOperator). Opaque fields use the STABLE per-realm WeakMap id
 *  (see module header) — same function object => same fragment, on
 *  every call, within this realm; a DIFFERENT function object (even one
 *  that is behaviorally identical) => a different fragment, always,
 *  since nothing can prove behavioral equivalence of two distinct
 *  closures. This intentionally means an opaque-containing construction
 *  reconstructed FRESH (e.g. by re-evaluating the graph) will generally
 *  get a NEW compilation fingerprint each time, even if "semantically"
 *  nothing changed — an honest consequence of opacity, not a bug: per
 *  Section 3, an opaque function carries no guarantee about what it
 *  closes over, so the compiler cannot claim otherwise. */
function _fieldFingerprintFragment(field) {
  if (field.kind === 'opaque') {
    return { text: `opaque#${_stableOpaqueId(field.ref)}`, sessionOnly: true };
  }
  return { text: `${field.kind}(${_canonicalize(field.parameters)})`, sessionOnly: false };
}

/** Canonical fragment for a region — structural parameters + source
 *  descriptor (a region reading a DIFFERENT upstream node/region is not
 *  the same region, even with identical parameters — same rule
 *  analyzeCSE's _regionKey already applies, reimplemented independently
 *  here per this file's own opaque-identity requirements). */
function _regionFingerprintFragment(region) {
  if (region.kind === 'opaque' || region.parameters === null) {
    // A region with no declared parameters (untagged) has nothing
    // stable to fingerprint about its OWN construction — but unlike an
    // opaque geometry/mapper/blendOperator field, a region object itself
    // is never stored in the IR as a bare function reference, so there
    // is no WeakMap-able identity to fall back on either. Treated the
    // same as a fully opaque field: unique per node path, via the
    // caller-supplied path string (see _fingerprintNode below), which is
    // stable WITHIN one fingerprint() call but — correctly — does not
    // claim cross-call stability for an untagged region, since nothing
    // about an untagged region proves it.
    return { text: null, sessionOnly: true }; // text filled in by caller with the path, see below
  }
  const sourcePart = region.source === null ? 'none' : _canonicalize(region.source);
  return { text: `${region.kind}(${_canonicalize(region.parameters)})@${sourcePart}`, sessionOnly: false };
}

/**
 * Recursively build the canonical fingerprint text for one IR node,
 * WITHOUT hashing yet — returns { text, sessionOnly } so the caller can
 * decide, at the top level, whether to warn/reject a sessionOnly result
 * for persistence purposes (Macro's job, not this file's).
 */
function _fingerprintNode(irNode, path) {
  const geomFrag = _fieldFingerprintFragment(irNode.geometry);
  const mapperFrag = _fieldFingerprintFragment(irNode.mapper);
  const blendFrag = _fieldFingerprintFragment(irNode.blendOperator);

  let sessionOnly = geomFrag.sessionOnly || mapperFrag.sessionOnly || blendFrag.sessionOnly;

  const childParts = irNode.children.map((childPair, i) => {
    const childPath = `${path}.children[${i}]`;
    let regionFrag = _regionFingerprintFragment(childPair.region);
    if (regionFrag.text === null) {
      regionFrag = { text: `untagged-region@${childPath}`, sessionOnly: true };
    }
    sessionOnly = sessionOnly || regionFrag.sessionOnly;
    const childResult = _fingerprintNode(childPair.node, childPath);
    sessionOnly = sessionOnly || childResult.sessionOnly;
    return `${regionFrag.text}=>${childResult.text}`;
  });

  // ARRAY ORDER preserved — semantically load-bearing (left-to-right fold),
  // same as every other pass in this compiler.
  const text = `g:${geomFrag.text};m:${mapperFrag.text};b:${blendFrag.text};c:[${childParts.join('|')}]`;
  return { text, sessionOnly };
}

const _IR_SHAPE_ERROR =
  'expected an IR node (output of normalize()) — got something whose geometry/mapper/blendOperator are not ' +
  '{kind,...} objects. If you have a live GeometryNode, call normalize() on it first.';

function _assertIRShape(irNode, callerName) {
  const hasIRShapedField = (f) => f && typeof f === 'object' && typeof f.kind === 'string';
  if (
    !irNode || typeof irNode !== 'object' ||
    !Array.isArray(irNode.children) ||
    !hasIRShapedField(irNode.geometry) ||
    !hasIRShapedField(irNode.mapper) ||
    !hasIRShapedField(irNode.blendOperator)
  ) {
    throw new Error(`fingerprint.js: ${callerName}: ${_IR_SHAPE_ERROR}`);
  }
}

const SCHEMA_VERSION = 1;

/**
 * Compilation / semantic fingerprint — "what construction is this?"
 *
 * PURE and GRAPH-AGNOSTIC: takes only an IR tree (normalize()'d;
 * independent of whether any analyze() sub-pass has also run — none of
 * their output participates, by design, see module header). Two IR trees
 * built from structurally identical constructions (same kinds, same
 * structural parameters, same child order, same region sources) ALWAYS
 * produce the same fingerprint string, regardless of which JS objects
 * constructed them or when.
 *
 * @param {object} irNode
 * @returns {{ fingerprint: string, sessionOnly: boolean, schemaVersion: number }}
 *   sessionOnly:true means this fingerprint's stability is only proven
 *   for the CURRENT JS realm (the tree contains at least one opaque
 *   field or untagged region) — Macro-level persistence logic must treat
 *   such a fingerprint as valid for cache reuse WITHIN this session only,
 *   never assume it survives a reload. schemaVersion changes whenever
 *   this file's own canonicalization rules change, so a fingerprint
 *   computed by an old compiler version can be told apart from a new one
 *   rather than silently compared as equal.
 * @throws {Error} on malformed input (not a normalize()'d IR node).
 */
export function fingerprint(irNode) {
  _assertIRShape(irNode, 'fingerprint');
  const { text, sessionOnly } = _fingerprintNode(irNode, 'root');
  return { fingerprint: `hseg-v${SCHEMA_VERSION}:${text}`, sessionOnly, schemaVersion: SCHEMA_VERSION };
}

/**
 * Collect every external dependency in the tree — same traversal shape as
 * analyzeDependencies, reimplemented locally (not imported from there)
 * because this file needs the RAW dependency descriptors in tree order
 * for resolver invocation, not analyzeDependencies' already-assembled
 * per-node report shape. Kept intentionally simple and independent.
 */
function _collectExternalDependencies(irNode, path, out) {
  const pushIfOpaque = (fieldName, field) => {
    if (field.kind === 'opaque') {
      out.push({ kind: 'opaqueFunction', field: fieldName, path, ref: field.ref });
    }
  };
  pushIfOpaque('geometry', irNode.geometry);
  pushIfOpaque('mapper', irNode.mapper);
  pushIfOpaque('blendOperator', irNode.blendOperator);

  irNode.children.forEach((childPair, i) => {
    const childPath = `${path}.children[${i}]`;
    if (childPair.region.source !== null) {
      out.push({ kind: childPair.region.source.type, field: `${childPath}.region`, path: childPath, source: childPair.region.source });
    }
    _collectExternalDependencies(childPair.node, childPath, out);
  });
}

/**
 * Dependency / materialization fingerprint — "is this particular
 * materialized instance still current?" A SEPARATE operation from
 * fingerprint() above, per the settled principle: fingerprint() decides
 * WHAT the construction is; this decides WHETHER a specific instance is
 * still valid, by folding in CURRENT external state.
 *
 * @param {object} irNode
 * @param {function} resolveExternalState  REQUIRED. Called once per
 *   external dependency found in the tree, as
 *   resolveExternalState(dependency) => JSON-serializable value | undefined,
 *   where `dependency` is one of:
 *     { kind: 'surfaceRegion', field, path, source: {type,hostNodeId,regionId} }
 *     { kind: 'upstreamNode',  field, path, source: {type,hostNodeId} }
 *     { kind: 'opaqueFunction', field, path, ref }  — NOTE: for this kind,
 *       the resolver is NOT consulted for a general "current state" (no
 *       sound way to ask what a closure currently computes) — see below.
 *   Only the caller (eventually: Macro) has access to the live graph
 *   needed to answer "what is this region's current sample content /
 *   this host node's current transform" etc. This function is otherwise
 *   completely graph-agnostic.
 *
 *   For 'opaqueFunction' dependencies, resolveExternalState is called too
 *   (so a caller MAY supply additional context if it has any — e.g. a
 *   version tag it tracks out-of-band), but its return value is OPTIONAL
 *   for this kind specifically: if it returns undefined for an
 *   opaqueFunction dependency, this function falls back to the stable
 *   per-realm WeakMap id (see fingerprint()'s own opaque handling) rather
 *   than throwing, since an opaque function's identity is already the
 *   best available signal and the caller may genuinely have nothing more
 *   to add. For 'surfaceRegion'/'upstreamNode' dependencies, an undefined
 *   return IS a hard error (see @throws) — those have real, resolvable
 *   state in the live graph, and silently omitting them from the
 *   fingerprint would be a real correctness hole (a stale Macro could
 *   pass validation it shouldn't).
 * @param {object} [capturedRuntimeParameters={}]  Explicitly passed by
 *   the caller — runtime parameters a Macro chose to CAPTURE (rather than
 *   promote to an input) at materialization time. NEVER inferred from
 *   arbitrary node parameters by this function itself — see Section 7.3's
 *   four-way choice, which belongs to the Macro layer, not here.
 * @returns {{ dependencyFingerprint: string, compilationFingerprint: string,
 *   sessionOnly: boolean, resolvedDependencies: Array }}
 * @throws {Error} on malformed IR input, or if resolveExternalState
 *   returns undefined for a surfaceRegion/upstreamNode dependency.
 */
export function computeDependencyFingerprint(irNode, resolveExternalState, capturedRuntimeParameters = {}) {
  _assertIRShape(irNode, 'computeDependencyFingerprint');
  if (typeof resolveExternalState !== 'function') {
    throw new Error('fingerprint.js: computeDependencyFingerprint requires resolveExternalState as a function — only the caller has access to the live graph needed to resolve external dependency state.');
  }

  const compilationResult = fingerprint(irNode);

  const dependencies = [];
  _collectExternalDependencies(irNode, 'root', dependencies);

  const resolvedDependencies = dependencies.map((dep) => {
    const resolved = resolveExternalState(dep);
    if (resolved === undefined) {
      if (dep.kind === 'opaqueFunction') {
        // Optional for this kind only — see doc comment above. Fall back
        // to the same stable per-realm id fingerprint() itself uses.
        return { kind: dep.kind, field: dep.field, path: dep.path, state: { text: `opaque#${_stableOpaqueId(dep.ref)}`, sessionOnly: true } };
      }
      throw new Error(
        `fingerprint.js: computeDependencyFingerprint: resolveExternalState returned undefined for a ` +
        `${dep.kind} dependency at ${dep.path} (field: ${dep.field}) — this dependency has real, resolvable ` +
        `state in the live graph, and silently omitting it would make this fingerprint unable to detect a ` +
        `real staleness case. Have the resolver return the dependency's current state explicitly.`
      );
    }
    return { kind: dep.kind, field: dep.field, path: dep.path, state: { text: _canonicalize(resolved), sessionOnly: false } };
  });

  const depText = resolvedDependencies
    .map(d => `${d.path}:${d.kind}=${d.state.text}`)
    .join('|');
  const runtimeText = _canonicalize(capturedRuntimeParameters);
  const sessionOnly = compilationResult.sessionOnly || resolvedDependencies.some(d => d.state.sessionOnly);

  const dependencyFingerprint =
    `hseg-dep-v${SCHEMA_VERSION}:${compilationResult.fingerprint}::deps[${depText}]::runtime[${runtimeText}]`;

  return {
    dependencyFingerprint,
    compilationFingerprint: compilationResult.fingerprint,
    sessionOnly,
    resolvedDependencies,
  };
}