// File: src/rendering/GLSLEvaluator.js
//
// ── Purpose ──────────────────────────────────────────────────────────────────
// Compiles a NodeGraph into GLSL source code for either 2D or 3D rendering.
//
// ── Mode system ──────────────────────────────────────────────────────────────
// generate(time, mode) accepts:
//   '2d'   — generates sceneSDF(vec2 p)  used by SDFRenderer
//   '3d'   — generates sceneSDF(vec3 p)  used by RayMarchRenderer
//   'auto' — detects from graph: if any solid/extrude/revolve node is present
//             uses '3d', otherwise '2d'
//
// In '3d' mode a compatibility shim is also emitted:
//   float sceneSDF(vec2 p) { return sceneSDF(vec3(p.x, p.y, 0.0)); }
// This allows SDFRenderer to still sample the cross-section at z=0.
//
// ── Node dimensionality ───────────────────────────────────────────────────────
// 2D nodes  — circle, regularPolygon, triangle, arc, lineSegment, polytope
//             schurBlend, tilingNode, symmetryFoldNode, symmetryOrbitNode, mobiusNode
//             These emit float fn(vec2 p)
//
// 3D nodes  — sphere, box, cylinder, capsule, torus, cone, plane
//             These emit float fn(vec3 p)
//
// Bridge nodes — extrudeNode, revolveNode
//             Input: 2D SDF   Output: 3D SDF
//             These emit float fn(vec3 p) and call their 2D input with vec2
//
// ── Topological sort ─────────────────────────────────────────────────────────
// Post-order DFS ensures every function is declared before it is called.
// GLSL requires forward declarations to be in order.
//
// ── Number formatting ────────────────────────────────────────────────────────
// All JS numbers go through _f(v) which guarantees a GLSL float literal
// (always has a decimal point, non-finite values become 1e10).
// ─────────────────────────────────────────────────────────────────────────────
import { isIdentityTransform, applyForwardTransform3D, applyInverseTransform3D } from '../utils/transform3D.js';
import { decimateSamples, decimateOrderedPath, MAX_MASK_SAMPLES, maskHasContent, deriveEmbedFramesFromMask, computeMaskDomeRadius, computeTotalArcLength, estimateDesiredMaskSampleCount, maskToParentSpace } from '../utils/surfaceMask.js';
import { NodeEvaluator } from '../graph/NodeEvaluator.js';
import { buildAnchorEmbedChildAndRegion } from '../hseg/guestProjectionGeometry.js';
import { buildMaskEmbedChildAndRegion } from '../hseg/maskGuestProjectionGeometry.js';
import { buildStrokeReliefGeometryNode, buildStrokeReliefChildAndRegion } from '../hseg/strokeReliefGeometry.js';
import { createGeometryNode } from '../hseg/GeometryNode.js';
import { normalize, analyzeDifferential, analyzeBounds, analyzeCSE, deriveRegionBounds } from '../hseg/HSEGCompiler.js';
import { emitEmbedGLSL, emitStrokeReliefGLSL, HSEG_GLSL_MAX_EMBED_FRAMES } from '../hseg/glslEmbedBackend.js';
import { emitPeriodicFoldGLSL, emitHostTransformPrefixGLSL } from '../hseg/glslPeriodicFoldBackend.js';
import { buildPeriodicFoldHostNode, buildPeriodicFoldRoot } from '../hseg/periodicFoldGeometry.js';
import { buildTilingFoldFn, foldMaskSamplesForTiling, certifySeamClearance, warnOnce } from '../utils/tilingFold.js';
import { buildAdaptiveFrameField, evaluateBlendedFrame, defaultFrameBandwidth } from '../utils/frameField.js';
import { RegionRegistry } from '../graph/RegionRegistry.js';
import { getImportedAsset, getImportedAssetVolume, requestAssetVolume } from '../import/ImportGeometry.js';


// Task 1 (HSEG compiler/render unification) — a shared, harmless stub
// passed as hostSDF/guestSDF whenever GLSLEvaluator constructs a REAL
// HSEG GeometryNode tree purely so HSEGCompiler.normalize()/analyze*()
// can inspect it. GLSLEvaluator generates shader TEXT; it never runs an
// SDF on the CPU to do so, and normalize() only ever reads a node's
// .semantic tag — it never calls .geometry/.mapper/.test. If this is
// ever actually invoked, that means some code path is evaluating an
// HSEG tree GLSLEvaluator built for inspection only, which is a real
// bug — hence the loud throw rather than a silent 0.
function _hsegStubSDF() {
  throw new Error(
    'GLSLEvaluator: HSEG construction stub SDF was invoked — this should never happen during shader ' +
    'generation. Stub SDFs exist only so normalize()/analyze() have a valid callable to inspect; they are ' +
    'never meant to be evaluated.'
  );
}

// Task 2.3 (4b GLSL-nesting safety cap) — an embedNode's guest block
// unrolls GLSL_EMBED_MAX_FRAMES frame slots per guest. Chaining embeds
// host→host (this embed's hostSdf wired to ANOTHER embed's result)
// multiplies, not adds, that unrolled cost: evaluating the outer embed's
// blend may call all the way down through every inner embed's own
// blend. 2.1/2.2 already proved arbitrary-depth nesting is CORRECT at
// the CPU level — this cap says nothing about correctness. It exists so
// a user who chains many embeds gets a loud, specific warning at the
// point the cost is actually incurred (shader generation), instead of a
// multi-minute ANGLE compile or an opaque driver failure discovered
// later. See _computeEmbedHostChainDepth below for what "depth" means
// here (host→host chain length only — NOT guest-on-guest, a different
// question with different cost characteristics, out of this cap's
// scope).
const EMBED_HOST_CHAIN_DEPTH_CAP = 3;

// Fixed-slot GLSL array sizes a mask can be baked into. Tiered rather
// than a single constant so the shader only recompiles when crossing a
// tier boundary at a deliberate commit (stroke release / flood click),
// never mid-drag — see _resolveMaskGlslTier below.
const GLSL_MASK_TIERS = [8, 16, 24, 32, 48, 64];

// Embed frame-field unroll width for GLSL. Shared by _generateEmbedNode's
// MAX_EMBED_FRAMES local (kept in sync with this constant — see that
// local's own comment for the ANGLE compile-time rationale) and by
// _computeEmbedFrameField's call into buildAdaptiveFrameField below.
// Bandwidth for the Wendland blend is a function of frame COUNT — asking
// buildAdaptiveFrameField for more frames than the shader actually
// unrolls silently tightens the kernel's support radius below what the
// unrolled frames can cover, producing gaps (no embedding effect at all,
// not just a coarser one) outside their support. See _computeEmbedFrameField
// for the full explanation.
// Single source of truth now lives in glslEmbedBackend.js — both the
// legacy unroll width and the HSEG backend's unroll width MUST agree
// (same hard ANGLE compile-time constraint), so this is a structural
// import rather than two separately-declared constants kept in sync by
// convention.
const GLSL_EMBED_MAX_FRAMES = HSEG_GLSL_MAX_EMBED_FRAMES;

function _forwardRotateDirectionGLSL(dir, t) {
  const rx = t.rotateX ?? 0, ry = t.rotateY ?? 0, rz = t.rotateZ ?? 0;
  let x = dir.x, y = dir.y, z = dir.z;
  if (rx !== 0) { const c = Math.cos(rx), s = Math.sin(rx); const ny = y*c - z*s, nz = y*s + z*c; y = ny; z = nz; }
  if (ry !== 0) { const c = Math.cos(ry), s = Math.sin(ry); const nx = x*c + z*s, nz = -x*s + z*c; x = nx; z = nz; }
  if (rz !== 0) { const c = Math.cos(rz), s = Math.sin(rz); const nx = x*c - y*s, ny = x*s + y*c; x = nx; y = ny; }
  return { x, y, z };
}

function _transformFrameToHostParentSpaceGLSL(frame, hostTransform) {
  const scale = hostTransform.scale ?? 1;
  const safeScale = Math.abs(scale) > 1e-6 ? scale : 1e-6;
  const c0 = applyForwardTransform3D(frame.c0, hostTransform);
  const N  = _forwardRotateDirectionGLSL(frame.N, hostTransform);
  const T  = _forwardRotateDirectionGLSL(frame.T, hostTransform);
  const B = {
    x: N.y*T.z - N.z*T.y, y: N.z*T.x - N.x*T.z, z: N.x*T.y - N.y*T.x,
  };
  return { c0, N, T, B, Sxx: frame.Sxx / safeScale, Sxy: frame.Sxy / safeScale, Syy: frame.Syy / safeScale };
}

// Node types that produce a 3D SDF (float fn(vec3 p))
const SOLID_TYPES = new Set([

  'sphere', 'box', 'cylinder', 'capsule', 'torus', 'cone', 'plane', 'importedGeometry'
]);

// Node types that bridge 2D→3D
const BRIDGE_TYPES = new Set([
  'extrudeNode', 'revolveNode'
]);

// Binary SDF blend aliases supported by NodeEvaluator and GLSLEvaluator
const BINARY_BLEND_TYPES = new Set([
  'rUnion',
  'rIntersection',
  'rDifference',
  'schurBlend',
  'rBlend',
  'morphBlend',
]);

// Mapper node types with a standalone (no chained `base` input) GLSL
// implementation. periodicMapper/temporalMapper/recursiveMapper/
// blendedMapper/compositeMapper deliberately excluded — they chain a
// `base` mapper input and need additional resolution logic, deferred.
const MAPPER_TYPES = new Set([
  'identityMapper', 'polynomialMapper', 'sinusoidalMapper',
  'exponentialMapper', 'logarithmicMapper', 'powerMapper',
]);

export class GLSLEvaluator {
  /**
   * @param {NodeGraph} graph
   */
  constructor(graph) {
    this.graph    = graph;
    this.uniforms = new Map();
    // Array-valued uniforms — separate from `uniforms` (always
    // float-valued) because they need a different upload call
    // (gl.uniform3fv/1fv vs gl.uniform1f) and a different GLSL
    // declaration (`uniform vec3 name[N]` vs `uniform float name`). See
    // _maskFieldGLSL for what populates these.
    this.vecUniforms = new Map(); // name → { data: Float32Array, size: 3|1 }
    this.intUniforms  = new Map(); // name → integer value
    this._time    = 0;
        // Persists ACROSS generate() calls — the whole point is to avoid
    // rebuilding embedNode's expensive frame field every animation frame
    // when nothing relevant has changed. Now backed by RegionRegistry
    // (src/graph/RegionRegistry.js) instead of a raw Map, as the first
    // real consumer proving that abstraction against production code.
    //
    // SCOPE NOTE — deliberately UNCHANGED behavior in this pass: regions
    // are still looked up per embedNode id via _embedRegionIds below,
    // exactly mirroring the old Map's keying. Two embedNodes sharing one
    // host still do NOT share a cache entry yet, even though they could
    // in principle if their anchor/regionSize/host-state all match —
    // that cross-embed sharing is a genuine behavior change, deliberately
    // deferred to its own separate step rather than bundled in here.
    this._regionRegistry = new RegionRegistry();
    this._embedRegionIds = new Map(); // cacheKey (embedNode id) → regionId
    // Persists ACROSS generate() calls, same reasoning — keyed by HOST
    // node id (the mask lives on the host, not on any one consumer of
    // it). See _resolveMaskGlslTier: only grows at a paint commit, never
    // mid-drag, so live dragging never forces an array-size recompile.
    // Backed by RegionRegistry as of Step 2 — see _getOrCreateMaskRegion
    // and destroyRegionsForNode below.
    this._maskRegionIds = new Map(); // hostNodeId → regionId

    // 'legacy' | 'hseg' — see HSEG_GLSL_Remaining_Tasks step 5. Default
    // is now 'hseg'. Non-tiling paths (stroke-relief, anchor-guest,
    // mask-guest, nested, multi-guest) are pixel-proven against a broad
    // camera/parameter corpus (Task 4.0: 26/26 equivalent, divergences
    // documented). Tiling paths (fold, isoOffset, host transform/mapper,
    // anchor-guest and mask-guest frame/mask coordinate spaces, seam
    // crossing) are each fixed and verified against targeted
    // hand-built scenes, not a broad pixel sweep — real but narrower
    // evidence than the non-tiling corpus.
    //
    // 'legacy' remains fully reachable by explicit assignment — not
    // deleted (a separate, later step) — so any problem this gate's
    // narrower tiling coverage missed has an immediate one-line
    // rollback: set this back to 'legacy'.
    //
    this.glslEvaluationMode = 'hseg';

    // Narrow, explicit interface into this evaluator's own stateful GLSL-
    // generation services — see glslEmbedBackend.js's module header for
    // the separation this maintains: that file decides WHAT GLSL
    // semantics to emit; this ctx supplies HOW GLSLEvaluator's own
    // uniform/mask-function machinery works. Never pass `this` directly —
    // that would make the separation cosmetic.
    this._hsegGlslCtx = {
      f: (n) => this._f(n),
      uniformFloat: (nodeLike, key, value) => this._uniformFloat(nodeLike, key, value),
      maskFieldFn: (hostNode, mask, cacheKey) => this._maskFieldGLSL(hostNode, mask, cacheKey),
      maskDistFn: (hostNode, mask, cacheKey) => this._maskDistanceGLSL(hostNode, mask, cacheKey),
      fnName: (id) => this._fnName(id),
    };
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Compile the node graph to GLSL.
   *
   * @param  {number} time   Seconds since start
   * @param  {string} mode   '2d' | '3d' | 'auto'
   * @returns {{ source: string, uniforms: Map<string,number>, rootFn: string|null }}
   */
  generate(time = 0, mode = 'auto') {
    this.uniforms.clear();
    this.vecUniforms.clear();
    this.intUniforms.clear();
    this._time = time;
    this._maskFnCache = new Map();
    this._maskFnDecls = [];
    this._maskDistFnCache = new Map();   // ← add this
    this._uniformDecls = new Set();

    // Resolve effective mode
    if (mode === 'auto') {
      mode = this._detectMode();
    }

    // Locate output node
    let outputNode = null;
    this.graph.nodes.forEach(node => {
      if (node.type === 'outputNode') outputNode = node;
    });
    if (!outputNode) {
      return { source: '', uniforms: this.uniforms, vecUniforms: this.vecUniforms, intUniforms: this.intUniforms, rootFn: null };
    }

    const allIncoming = this.graph.getAllIncomingEdges(outputNode.id, 'sdf');
    if (allIncoming.length === 0) {
      return { source: '', uniforms: this.uniforms, vecUniforms: this.vecUniforms, intUniforms: this.intUniforms, rootFn: null };
    }
    // Use first edge for backward-compat; multi-source handled in sceneSDF below
    const incoming = allIncoming[0];

    // Topological sort
    const order = this._topologicalSort();

    // Only generate GLSL for nodes actually reachable from the output —
    // see _computeReachableNodes's header for why. Without this, adding a
    // freshly-created, unlinked node to the canvas still forced a full
    // shader recompile purely because the concatenated source string grew
    // by one dead-code function block.
    const reachable = this._computeReachableNodes(outputNode);

    // Generate one function per REACHABLE node
    const functions = [];
    for (const nodeId of order) {
      const node = this.graph.nodes.get(nodeId);
      if (!node || node.type === 'outputNode') continue;
      if (!reachable.has(nodeId)) continue;
      const glsl = this._generateNode(node, mode);
      if (glsl) functions.push(glsl);
    }

    // Build sceneSDF — supports multiple inputs via implicit min-union
    const allNodes  = allIncoming.map(e => this.graph.nodes.get(e.fromNode)).filter(Boolean);
    const allFns    = allIncoming.map(e => this._fnName(e.fromNode));
    const anyIs3D   = allNodes.some(n => this._nodeOutputIs3D(n));

    let sceneSDFStr;
    const rootFn = allFns[0];   // still needed for return value

    if (mode === '3d') {
      if (allFns.length === 1) {
        const call = anyIs3D ? `${allFns[0]}(p)` : `${allFns[0]}(p.xy)`;
        sceneSDFStr = `float sceneSDF(vec3 p) {\n  return ${call};\n}`;
      } else {
        const calls = allFns.map((fn, i) => {
          const is3D = this._nodeOutputIs3D(allNodes[i]);
          return is3D ? `${fn}(p)` : `${fn}(p.xy)`;
        });
        const body = calls.map((c, i) =>
          i === 0 ? `  float d = ${c};` : `  d = min(d, ${c});`
        ).join('\n');
        sceneSDFStr = `float sceneSDF(vec3 p) {\n${body}\n  return d;\n}`;
      }
      sceneSDFStr += `\nfloat sceneSDF(vec2 p) { return sceneSDF(vec3(p.x, p.y, 0.0)); }`;
    } else {
      if (allFns.length === 1) {
        const call = anyIs3D ? `${allFns[0]}(vec3(p.x, p.y, 0.0))` : `${allFns[0]}(p)`;
        sceneSDFStr = `float sceneSDF(vec2 p) {\n  return ${call};\n}`;
      } else {
        const calls = allFns.map((fn, i) => {
          const is3D = this._nodeOutputIs3D(allNodes[i]);
          return is3D ? `${fn}(vec3(p.x, p.y, 0.0))` : `${fn}(p)`;
        });
        const body = calls.map((c, i) =>
          i === 0 ? `  float d = ${c};` : `  d = min(d, ${c});`
        ).join('\n');
        sceneSDFStr = `float sceneSDF(vec2 p) {\n${body}\n  return d;\n}`;
      }
    }

    // ── Output-level placement transform ─────────────────────────────────
    // Rename the combined body to sceneSDF_raw, then generate a wrapper
    // sceneSDF that applies the inverse output-transform before delegating.
    // This applies once to the FULLY COMBINED result regardless of how many
    // source branches feed into the output node — identical semantics to
    // the CPU getRootSDF() wrapper in NodeEvaluator.js.
    sceneSDFStr = sceneSDFStr.replace(/sceneSDF/g, 'sceneSDF_raw');

    const op = outputNode.params;
    const placeTx = this._f(op.posX    ?? 0);
    const placeTy = this._f(op.posY    ?? 0);
    const placeTz = this._f(op.posZ    ?? 0);
    const placeRx = this._f(op.rotateX ?? 0);
    const placeRy = this._f(op.rotateY ?? 0);
    const placeRz = this._f(op.rotateZ ?? 0);

    let placementWrapper;
    if (mode === '3d') {
      // Full 3D placement — translation + all three rotation axes.
      placementWrapper = `
float sceneSDF(vec3 p) {
  vec3 q = p - vec3(${placeTx}, ${placeTy}, ${placeTz});

  // Inverse Z rotation (undo roll)
  { float cz = cos(-${placeRz}); float sz = sin(-${placeRz});
    q = vec3(q.x*cz - q.y*sz, q.x*sz + q.y*cz, q.z); }

  // Inverse Y rotation (undo yaw)
  { float cy = cos(-${placeRy}); float sy = sin(-${placeRy});
    q = vec3(q.x*cy + q.z*sy, q.y, -q.x*sy + q.z*cy); }

  // Inverse X rotation (undo pitch)
  { float cx = cos(-${placeRx}); float sx = sin(-${placeRx});
    q = vec3(q.x, q.y*cx - q.z*sx, q.y*sx + q.z*cx); }

  return sceneSDF_raw(q);
}
float sceneSDF(vec2 p) { return sceneSDF(vec3(p.x, p.y, 0.0)); }`;
    } else {
      // 2D placement — translation in XY + rotation around Z only.
      // posZ/rotateX/rotateY are not meaningful in 2D render modes
      // (contours/fill/arcs) and are intentionally ignored here.
      placementWrapper = `
float sceneSDF(vec2 p) {
  vec2 q = p - vec2(${placeTx}, ${placeTy});
  { float c = cos(-${placeRz}); float s = sin(-${placeRz});
    q = vec2(q.x*c - q.y*s, q.x*s + q.y*c); }
  return sceneSDF_raw(q);
}`;
    }

    sceneSDFStr += '\n' + placementWrapper;

    // Defensive consistency check: every mask function name handed out by
    // _maskFieldGLSL() during this generate() call must have a matching
    // declaration queued in _maskFnDecls, or the shader will compile-fail
    // with a cryptic "no matching overloaded function found" at the CALL
    // site rather than pointing at the real problem (a missing
    // declaration). Surfaces that mismatch immediately and loudly instead
    // of silently producing a broken shader.
    this._maskFnCache.forEach((fnName) => {
      const hasDecl = this._maskFnDecls.some(d => d.includes(`float ${fnName}(`));
      if (!hasDecl) {
        console.error(
          `GLSLEvaluator: mask function "${fnName}" was referenced but never ` +
          `declared — the generated shader will fail to compile. This means ` +
          `_maskFnDecls is not being included in the final source assembly, ` +
          `or _maskFieldGLSL's push() is not running for this node.`
        );
      }
    });

    const uniformDeclBlock = [...this._uniformDecls].map(n => `uniform float ${n};`).join('\n');
    const source = [this._preamble(), uniformDeclBlock, ...this._maskFnDecls, ...functions, sceneSDFStr].join('\n\n');
    return { source, uniforms: this.uniforms, vecUniforms: this.vecUniforms, intUniforms: this.intUniforms, rootFn };
  }

  // ── Mode detection ────────────────────────────────────────────────────────

  /**
   * Detect rendering mode from graph content.
   * Returns '3d' if any solid, extrude, or revolve node is present.
   */
  _detectMode() {
    let has3D = false;
    this.graph.nodes.forEach(node => {
      if (SOLID_TYPES.has(node.type) || BRIDGE_TYPES.has(node.type)) {
        has3D = true;
      }
    });
    return has3D ? '3d' : '2d';
  }

  /**
   * Returns true if a node produces a 3D SDF output (float fn(vec3 p)).
   * For passthrough transform nodes this depends on whether their input is 3D.
   * For binary blend nodes we check both inputs, because either one can force 3D.
   */
  _nodeOutputIs3D(node, visited = new Set()) {
    if (!node) return false;

    // Prevent infinite loops on malformed graphs
    if (visited.has(node.id)) return false;
    visited.add(node.id);

    // Solid primitives are always 3D
    if (SOLID_TYPES.has(node.type)) return true;

    // Bridge nodes (extrude, revolve) always output 3D
    if (BRIDGE_TYPES.has(node.type)) return true;

    // Binary blend nodes: output dimension follows either input
    if (BINARY_BLEND_TYPES.has(node.type)) {
      const ports = ['sdfA', 'sdfB'];
      for (const portName of ports) {
        const edge = this.graph.getIncomingEdge(node.id, portName);
        if (!edge) continue;
        const inputNode = this.graph.nodes.get(edge.fromNode);
        if (this._nodeOutputIs3D(inputNode, visited)) return true;
      }
      return false;
    }

    // ifsBlend in fold3d mode always emits float fn(vec3 p) regardless of
    // input dimensionality — the 3D octant fold touches Z unconditionally.
    // affine/fold2d modes are unaffected and remain in PASSTHROUGH below.
    if (node.type === 'ifsBlend' && node.params.transformMode === 'fold3d') return true;

    // twistNode, bendNode, and transform3DNode always emit float fn(vec3 p)
    // regardless of input — their GLSL templates are inherently 3D
    // (they translate/rotate in 3D space). _nodeOutputIs3D must return
    // true for them unconditionally.
    const ALWAYS_3D_OUTPUT = new Set(['twistNode', 'bendNode', 'transform3DNode', 'embedNode']);;
    if (ALWAYS_3D_OUTPUT.has(node.type)) return true;

    // Passthrough transform nodes inherit dimensionality from their input
    const PASSTHROUGH = new Set([
      'noiseDisplaceNode', 'repeatNode',
      'symmetryFoldNode', 'symmetryOrbitNode', 'tilingNode', 'mobiusNode',
      'ifsBlend'
    ]);
    if (PASSTHROUGH.has(node.type)) {
      const edge = this.graph.getIncomingEdge(node.id, 'sdf');
      if (!edge) return false;
      const inputNode = this.graph.nodes.get(edge.fromNode);
      return this._nodeOutputIs3D(inputNode, visited);
    }

    return false;
  }

  // ── Preamble ──────────────────────────────────────────────────────────────

  _preamble() {
    return `// ── GLSLEvaluator generated preamble ──────────────────────────

float rUnion(float a, float b, float s) {
  // Smooth minimum — correct for negative-inside SDF convention.
  // Returns min(a,b) far from the boundary; smooth transition within k units.
  // Mapping: k = s*0.05 so that default s=8 gives a 0.4-unit blend zone.
  //
  // Correctness check (all cases):
  //   outside both (a>0,b>0)  → min → positive ✓
  //   inside A only (a<0,b>0) → min → a (negative) ✓
  //   inside B only (a>0,b<0) → min → b (negative) ✓
  //   inside both  (a<0,b<0)  → min → more negative ✓
  float k = max(s * 0.05, 0.05);
  float h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}
float rIntersection(float a, float b, float s) {
  // Hard max — correct for all intersection sizes including thin regions.
  // Smooth max with the previous k=0.4 added +0.1 correction, shrinking
  // thin intersections to zero and making them invisible.
  // max(a,b) is Lipschitz-1 and gives exact SDF convention in all cases.
  return max(a, b);
}
float rDifference(float a, float b, float s) {
  // max(a, −b): positive outside A−B, negative inside crescent.
  return rIntersection(a, -b, s);
}
float smoothMax(float a, float b, float s) {
  // -smoothMin(-a,-b) — the max-side counterpart to rUnion's smooth min,
  // used to blend overlapping mask domes into a continuous ridge instead
  // of a chain of visibly separate petals (see mask_N below).
  return -rUnion(-a, -b, s);
}

// ── Shared noise helpers ────────────────────────────────────────────────────
// Declared once in the preamble so that any number of noiseDisplaceNode
// instances in the same graph can reference these functions without each
// one redefining them — which would cause a GLSL "function already has a
// body" compile error. Both 2D and 3D variants are declared here so either
// can be called from any noise node regardless of its input dimensionality.
float ndHash(float n) { return fract(sin(n) * 43758.5453); }

float ndNoise3(vec3 p) {
  float ix=floor(p.x); float iy=floor(p.y); float iz=floor(p.z);
  float fx=fract(p.x); float fy=fract(p.y); float fz=fract(p.z);
  float ux=fx*fx*(3.0-2.0*fx);
  float uy=fy*fy*(3.0-2.0*fy);
  float uz=fz*fz*(3.0-2.0*fz);
  return mix(
    mix(mix(ndHash(ix    +iy*57.0+iz*113.0), ndHash(ix+1.0+iy*57.0    +iz*113.0), ux),
        mix(ndHash(ix    +(iy+1.0)*57.0+iz*113.0), ndHash(ix+1.0+(iy+1.0)*57.0+iz*113.0), ux), uy),
    mix(mix(ndHash(ix    +iy*57.0+(iz+1.0)*113.0), ndHash(ix+1.0+iy*57.0+(iz+1.0)*113.0), ux),
        mix(ndHash(ix    +(iy+1.0)*57.0+(iz+1.0)*113.0), ndHash(ix+1.0+(iy+1.0)*57.0+(iz+1.0)*113.0), ux), uy),
    uz);
}

float ndNoise2(vec2 p) {
  float ix=floor(p.x); float iy=floor(p.y);
  float fx=fract(p.x); float fy=fract(p.y);
  float ux=fx*fx*(3.0-2.0*fx);
  float uy=fy*fy*(3.0-2.0*fy);
  return mix(
    mix(ndHash(ix    +iy*57.0), ndHash(ix+1.0+iy*57.0),     ux),
    mix(ndHash(ix    +(iy+1.0)*57.0), ndHash(ix+1.0+(iy+1.0)*57.0), ux),
    uy);
}
// ── End shared noise helpers ────────────────────────────────────────────────
`;
  }

  // ── Per-node dispatch ─────────────────────────────────────────────────────

  /**
   * Generate a GLSL function for one node.
   * Dispatches to 2D or 3D template based on node type.
   */
  _generateNode(node, mode) {
    let glsl;
    if (SOLID_TYPES.has(node.type)) {
      glsl = this._generate3DNode(node);
    } else if (BRIDGE_TYPES.has(node.type)) {
      glsl = this._generateBridgeNode(node);
    } else if (node.type === 'embedNode') {
      // CORRECTED: embedNode's function IS a normal float fn(vec3 p) SDF
      // signature and SHOULD go through the wrap step below like any
      // other 3D node. It was previously special-cased to return
      // directly, which silently meant embedNode's own Transform section
      // (position/rotate/scale) never applied in GLSL — even though the
      // identical CPU path applied it correctly (NodeEvaluator's
      // _applyNodeTransform runs on every node type unconditionally).
      // Fixed by falling through to the same wrap step as everything else.
      glsl = this._generateEmbedNode(node);
    } else if (MAPPER_TYPES.has(node.type)) {
      // Mapper functions are float-in/float-out (no spatial position of
      // their own), so _wrapWithNodeTransform — which assumes a
      // point-in/distance-out SDF signature — does not apply. Return
      // directly rather than falling through to the wrap step below.
      return this._generateMapperNode(node);
    } else {
      glsl = this._generate2DNode(node, mode);
    }
    // Nodes with no GLSL representation (outputNode, time/oscillator, and
    // the not-yet-implemented chained mapper types) return null — nothing
    // to wrap.
    if (!glsl) return glsl;
    return this._wrapWithNodeTransform(node, glsl);
  }

  _mapperFnName(nodeId) { return `map_${nodeId}`; }

  /**
   * Generate a GLSL function for a standalone mapper node: float fn(float d).
   * This is the DistanceMapper case from GeometryMapper.js — reads/writes
   * only the distance field, so a plain float→float GLSL function is the
   * complete and correct implementation.
   *
   * CONFIDENCE NOTE: polynomialMapper and sinusoidalMapper match
   * NodeEvaluator's CPU formulas (DistanceMapping.js) exactly, confirmed
   * against that file. exponential/logarithmic/power below now ALSO match
   * DistanceMapping.js exactly (createExponentialMapping/
   * createLogarithmicMapping/createPowerMapping), including logarithmic's
   * guard against log(non-positive) — ported directly from its `arg > 0 ?
   * ... : e` fallback.
   */
  _generateMapperNode(node) {
    const fn = this._mapperFnName(node.id);
    const p  = node.params;

    switch (node.type) {
      case 'identityMapper':
        return `// identityMapper node ${node.id}
float ${fn}(float d) { return d; }`;

      case 'polynomialMapper': {
        const c0 = this._f(p.c0 ?? 0), c1 = this._f(p.c1 ?? 1),
              c2 = this._f(p.c2 ?? 0), c3 = this._f(p.c3 ?? 0);
        const band = this._f(Math.max(p.band ?? 1.0, 1e-4));
        // Windowed/additive — matches DistanceMapping.js's
        // createPolynomialMapping exactly. f(d) === d exactly once |d| >= band.
        return `// polynomialMapper node ${node.id}
float ${fn}(float d) {
  float raw = ${c0} + ${c1}*d + ${c2}*d*d + ${c3}*d*d*d;
  float perturb = raw - d;
  float ad = abs(d);
  if (ad >= ${band}) return d;
  float x = ad / ${band};
  float w = 1.0 - x*x*(3.0-2.0*x);
  return d + w * perturb;
}`;
      }

      case 'sinusoidalMapper': {
        const a = this._f(p.a ?? 1), b = this._f(p.b ?? 4), e = this._f(p.e ?? 0);
        const band = this._f(Math.max(p.band ?? 1.0, 1e-4));
        const animated = (p.animated ?? 'no') === 'yes';
        const speed = this._f(p.speed ?? 0.8);
        const phase = animated
          ? `${this._f(p.c ?? 0)} + sin(uTime * ${speed}) * 3.14159265`
          : this._f(p.c ?? 0);
        // Windowed/additive — see DistanceMapping.js's createSinusoidalMapping
        // for the full derivation of why this is required (spurious
        // concentric zero-crossing "shells" otherwise). f(d) === d exactly
        // once |d| >= band, so no shell can exist beyond that radius.
        return `// sinusoidalMapper node ${node.id} (animated=${animated})
float ${fn}(float d) {
  float ad = abs(d);
  if (ad >= ${band}) return d;
  float x = ad / ${band};
  float w = 1.0 - x*x*(3.0-2.0*x);
  float perturb = ${a} * sin(${b}*d + ${phase}) + ${e};
  return d + w * perturb;
}`;
      }

      case 'exponentialMapper': {
        // f(d) = a * exp(b*d) + c — matches createExponentialMapping exactly.
        const a = this._f(p.a ?? 1), b = this._f(p.b ?? 1), c = this._f(p.c ?? 0);
        return `// exponentialMapper node ${node.id}
float ${fn}(float d) { return ${a} * exp(${b}*d) + ${c}; }`;
      }
      case 'logarithmicMapper': {
        // f(d) = a*log(b*d+c)+e if (b*d+c)>0, else e — matches
        // createLogarithmicMapping's guard against log(non-positive) exactly.
        const a = this._f(p.a ?? 1), b = this._f(p.b ?? 1),
              c = this._f(p.c ?? 1), e = this._f(p.e ?? 0);
        return `// logarithmicMapper node ${node.id}
float ${fn}(float d) {
  float arg = ${b}*d + ${c};
  return arg > 0.0 ? ${a} * log(arg) + ${e} : ${e};
}`;
      }
      case 'powerMapper': {
        // f(d) = a * d^b + c — matches createPowerMapping exactly.
        // GLSL's pow() is undefined for negative base — SDF distances are
        // routinely negative (inside the shape), so guard the sign the
        // same way sign()*pow(abs(d),b) would, preserving odd-power
        // symmetry (matches Math.pow's behavior for integer b; for
        // non-integer b Math.pow(negative,fractional) is already NaN in
        // JS too, so this GLSL guard is at least as correct as the CPU path).
        const a = this._f(p.a ?? 1), b = this._f(p.b ?? 2), c = this._f(p.c ?? 0);
        return `// powerMapper node ${node.id}
float ${fn}(float d) { return ${a} * sign(d) * pow(abs(d), ${b}) + ${c}; }`;
      }

      default:
        return `// mapper fallback node ${node.id}
float ${fn}(float d) { return d; }`;
    }
  }

  _resolveMapperFn(node, portName) {
    const edge = this.graph.getIncomingEdge(node.id, portName);
    if (!edge) return null;
    return this._mapperFnName(edge.fromNode);
  }

  /**
   * Resolve a mapper port to both its GLSL function name AND, where an
   * honest bound exists, its Lipschitz constant L (max |df/dd| over the
   * assumed operating range). This is the RIGOROUS fix for mapper +
   * ray-march incompatibility: a function with bounded |f'| ≤ L, applied
   * to an exact SDF, is itself Lipschitz-L in world space — dividing its
   * output by L makes it Lipschitz-1 (i.e. once again a safe, correct
   * distance-like value), BEFORE it's combined with anything else via
   * min/max. Since min/max of already-safe bounds is still a safe bound,
   * no other part of codegen needs to change — this is a per-node fix,
   * not a parallel "safe step" function threaded through the graph.
   *
   * lipschitz === null means no honest global/operating-range bound
   * exists for that mapper type (exponential, logarithmic, power — see
   * class-level notes). Those fall back to the existing heuristic
   * conservative-step mitigation in SceneManager, which is NOT a
   * mathematical guarantee, only a practical improvement.
   */
  _resolveMapperInfo(node, portName) {
    const edge = this.graph.getIncomingEdge(node.id, portName);
    if (!edge) return null;
    const mapperNode = this.graph.nodes.get(edge.fromNode);
    if (!mapperNode) return null;
    return {
      fnName: this._mapperFnName(edge.fromNode),
      lipschitz: this._computeMapperLipschitz(mapperNode),
    };
  }

  _computeMapperLipschitz(mapperNode) {
    const p = mapperNode.params || {};
    switch (mapperNode.type) {
      case 'identityMapper':
        return 1;
      case 'polynomialMapper': {
        // Now that the polynomial's deviation from identity is confined
        // to |d|<band (see the windowed GLSL/CPU implementations), the
        // bound only needs to hold WITHIN that band — no more "assume a
        // reasonable operating range" guesswork needed; this is now a
        // genuinely tight, honest bound.
        const band = Math.max(p.band ?? 1.0, 1e-4);
        const c0 = Math.abs(p.c0 ?? 0), c1m1 = Math.abs((p.c1 ?? 1) - 1),
              c2 = Math.abs(p.c2 ?? 0), c3 = Math.abs(p.c3 ?? 0);
        // |perturbation(d)| <= c0 + |c1-1|*band + c2*band² + c3*band³ for |d|<=band
        const Pmax  = c0 + c1m1 * band + c2 * band * band + c3 * band * band * band;
        // |perturbation'(d)| <= |c1-1| + 2*c2*band + 3*c3*band² for |d|<=band
        const Pmax1 = c1m1 + 2 * c2 * band + 3 * c3 * band * band;
        return 1 + (2 / band) * Pmax + Pmax1;
      }
      case 'sinusoidalMapper': {
        const a = Math.abs(p.a ?? 1), b = Math.abs(p.b ?? 4), e = Math.abs(p.e ?? 0);
        const band = Math.max(p.band ?? 1.0, 1e-4);
        return 1 + (2 / band) * (a + e) + a * b;
      }
      default:
        return null;
    }
  }

  /**
   * Count how many CONSECUTIVE embedNode ancestors precede `nodeId` via
   * its own 'hostSdf' edge — i.e. how deep a host→host→host chain of
   * embeds this node sits at the bottom of. Returns 0 for the ordinary,
   * single-level case (this embed's host is NOT itself an embedNode).
   *
   * Deliberately only walks 'hostSdf' edges. A guest-on-guest chain
   * (embed A's guestSdf wired from another embed's result) is a
   * different question with different GLSL cost characteristics — see
   * EMBED_HOST_CHAIN_DEPTH_CAP's own comment for why host→host
   * specifically is the multiplicative-cost case this cap addresses.
   *
   * Defensive cycle guard included even though NodeGraph.addEdge already
   * rejects cycles at edge-creation time — same belt-and-suspenders
   * posture NodeEvaluator's own `_resolving` set takes for the identical
   * reason (defense against some future path that mutates graph.edges
   * directly, bypassing addEdge).
   */
  _computeEmbedHostChainDepth(nodeId) {
    let depth = 0;
    let currentId = nodeId;
    const visited = new Set();
    while (true) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      const hostEdge = this.graph.getIncomingEdge(currentId, 'hostSdf');
      if (!hostEdge) break;
      const hostNode = this.graph.nodes.get(hostEdge.fromNode);
      if (!hostNode || hostNode.type !== 'embedNode') break;
      depth++;
      currentId = hostNode.id;
    }
    return depth;
  }

  /**
   * embedNode — implements the EmbeddingMapper contract from
   * GeometryMapper.js directly in GLSL (GLSL has no dynamic dispatch, so
   * the map(ctx) pattern that class documents has to be emitted as literal
   * shader code here, not routed through a runtime call).
   *
   * V1 scope: host and guest must both be 3D solids — this is the bounded
   * "basic" single-level version. A full recursive Geometry Node hierarchy
   * with pluggable coordinate providers is Phase 8 (advanced tier).
   */
  /**
   * embedNode — corrected version. See NodeEvaluator.js's matching case
   * for the full derivation of the bug this fixes: the tangent frame is
   * now built ONCE at the anchor's projected point (baked as GLSL
   * constants at generation time) rather than per-pixel from each query
   * point's own projection — which was provably degenerate (always
   * collapsed to a 1D line along the normal). This is also cheaper than
   * before: no per-pixel gradient recomputation, just one fixed frame.
   */
    _generateEmbedNode(node) {
    const fn = this._fnName(node.id);
    const p  = node.params;

    const hostFn = this._resolveInputFn(node, 'hostSdf');
    if (!hostFn) return this._fallback3D(fn, node.id, 'embedNode missing host');

    const edgeH = this.graph.getIncomingEdge(node.id, 'hostSdf');
    const hostNode = edgeH ? this.graph.nodes.get(edgeH.fromNode) : null;
    if (hostNode && !this._nodeOutputIs3D(hostNode)) {
      return this._fallback3D(fn, node.id, 'embedNode requires a 3D host');
    }

    // Task 2.3 — surface the compile-cost risk of a deep host→host embed
    // chain AT THE POINT IT'S ACTUALLY INCURRED (shader generation), per
    // the completion plan's "not silently degrading at the GLSL layer"
    // requirement. This warns; it does not block generation — a hard
    // block belongs at the graph-editing layer (NodeCanvas, when the
    // user wires the edge that would create the (cap)-th level), which
    // is a separate follow-up since this pass doesn't have that file's
    // content to diff against.
    const hostChainDepth = this._computeEmbedHostChainDepth(node.id);
    if (hostChainDepth >= EMBED_HOST_CHAIN_DEPTH_CAP) {
      console.warn(
        `embedNode ${node.id}: this embed sits ${hostChainDepth} levels deep in a host→host embed chain, ` +
        `at or beyond the current safety cap of ${EMBED_HOST_CHAIN_DEPTH_CAP}. Each nested level multiplies ` +
        `(not adds) GLSL frame-blend unroll cost — expect slow shader compilation and, past some point, a ` +
        `compile failure or driver instruction-count limit. Consider combining decorations as SIBLINGS on ` +
        `one host (embedNode's multi-guest support) instead of chaining host→host.`
      );
    }

    // MULTI-GUEST resolution — mirrors NodeEvaluator's own migrated
    // sibling construction exactly (same getAllIncomingEdges call, same
    // guestConfigs[i] convention, same "guest 0 falls back to this
    // card's own top-level params when it has no explicit config entry"
    // rule — that's what keeps every pre-existing single-guest saved
    // scene rendering byte-identical to before this change).
    const guestEdges = this.graph.getAllIncomingEdges(node.id, 'guestSdf');
    for (const edge of guestEdges) {
      const gNode = this.graph.nodes.get(edge.fromNode);
      if (gNode && !this._nodeOutputIs3D(gNode)) {
        console.warn(`embedNode ${node.id}: guest must be a 3D solid if connected.`);
        return this._fallback3D(fn, node.id, 'embedNode requires a 3D guest when one is connected');
      }
    }
    const guestFn = guestEdges.length > 0 ? this._fnName(guestEdges[0].fromNode) : null;

    const targetMask = node.params.regionId > 0
      ? (hostNode?.regions?.find(r => r.id === node.params.regionId) ?? null)
      : hostNode?.mask;
    const maskCacheKey = node.params.regionId > 0
      ? `${hostNode?.id}:region:${node.params.regionId}`
      : hostNode?.id;

    const useMaskFrames = !!(hostNode && maskHasContent(targetMask));
    const isPaintMaskGLSL = useMaskFrames && targetMask.mode !== 'curvatureFlood';

    const hostIsTiling = hostNode && hostNode.type === 'tilingNode';
    // LEGACY fold/host resolution — UNCHANGED, frozen exactly as before
    // Task 3.4, since 'legacy' mode's inline GLSL formulas are the
    // equivalence baseline Task 4 will delete outright once 'hseg' mode
    // is proven and made default. Still carries the same double-fold bug
    // Task 3.3 fixed on the CPU side (hostFn here is the tiling node's
    // OWN self-folding generated function, and tilingFoldGLSL folds a
    // SECOND time before calling it) — deliberately NOT fixed here; see
    // this method's 'hseg' branches below for the corrected construction.
    const tilingFoldGLSL = hostIsTiling ? this._buildTilingFoldGLSL(hostNode) : null;

    // Task 3.4 (4c-narrow GLSL migration) — 'hseg'-mode-only resolution of
    // the tiling node's OWN 'sdf' INPUT function (the unfolded
    // representative tile), mirroring NodeEvaluator.js's identical
    // tilingBaseSDF/useTilingHSEG resolution from Task 3.3. Only used by
    // the 'hseg' branches below; the legacy resolution above is untouched.
    // Unfolded base tile WITH the tiling node's isoOffset applied (see the
    // matching NodeEvaluator fix). When the offset is nonzero, a tiny
    // wrapper function carries it; it is prepended to this node's emitted
    // text (declared before use, same string).
    // CORRECTED — see periodicFoldGeometry.js and glslPeriodicFoldBackend.js
    // (emitHostTransformPrefixGLSL) headers. The tiling node's own
    // transform must run BEFORE folding, not after — that half is now
    // emitted separately as tilingHostTransformPrefixGLSL below, and
    // prepended to whichever fold text is ultimately used at both call
    // sites (search this file for "tilingHostTransformPrefixGLSL +").
    // tilingHostWrapperGLSL below carries only the VALUE half (iso,
    // tiling's own mapper, tiling's own scale) — applied to a point that
    // is, by construction, always already folded and transform-corrected.
    const rawBaseFnName = hostIsTiling ? this._resolveInputFn(hostNode, 'sdf') : null;
    let baseHostFnForTilingHSEG = rawBaseFnName;
    let tilingHostWrapperGLSL = '';
    let tilingHostTransformPrefixGLSL = '';
    if (rawBaseFnName) {
      const tEdge = this.graph.getIncomingEdge(hostNode.id, 'sdf');
      const tBase = tEdge ? this.graph.nodes.get(tEdge.fromNode) : null;
      const isCurveBase = !!tBase && ['lineSegment', 'triangle', 'arc'].includes(tBase.type);
      const iso = hostNode.params.isoOffset ?? (isCurveBase ? 0.15 : 0);

      const tilingMapperInfo = this._resolveMapperInfo(hostNode, 'mapper');
      const tilingMapFn = tilingMapperInfo?.fnName || null;
      const rawTilingScale = hostNode.transform?.scale ?? 1;
      const safeTilingScale = Math.abs(rawTilingScale) > 1e-6 ? rawTilingScale : 1e-6;
      const needsValueWrap = iso !== 0 || !!tilingMapFn || Math.abs(safeTilingScale - 1) > 1e-9;

      if (needsValueWrap) {
        baseHostFnForTilingHSEG = `${fn}_tileHostVal`;
        let mapLine = '';
        if (tilingMapFn && tilingMapperInfo.lipschitz !== null) {
          const Lval = this._f(Math.max(tilingMapperInfo.lipschitz, 1e-6));
          mapLine = `d = ${tilingMapFn}(d); d = d / ${Lval};`;
        } else if (tilingMapFn) {
          mapLine = `d = ${tilingMapFn}(d);`;
        }
        tilingHostWrapperGLSL = `// tiling host VALUE wrapper (iso-correction + own mapper + own scale) for embedNode ${node.id} — called on the ALREADY folded+transform-corrected point
float ${baseHostFnForTilingHSEG}(vec3 p) {
  float d = ${rawBaseFnName}(p)${iso !== 0 ? ` - ${this._f(iso)}` : ''};
  ${mapLine}
  return d * ${this._f(safeTilingScale)};
}
`;
      }

      if (!isIdentityTransform(hostNode.transform)) {
        tilingHostTransformPrefixGLSL = emitHostTransformPrefixGLSL(hostNode.transform, this._hsegGlslCtx);
      }
    }
    const useTilingHSEGForGLSL = hostIsTiling && !!rawBaseFnName;
    const tilingFoldFnForGLSL = useTilingHSEGForGLSL ? buildTilingFoldFn(hostNode.params) : null;

    // ── NO-GUEST STROKE-RELIEF PATH ─────────────────────────────────────
    if (guestEdges.length === 0) {
      if (!isPaintMaskGLSL) {
        return `// embedNode ${node.id}  (no guest, no paint — passthrough)
float ${fn}(vec3 p) {
  return ${hostFn}(p);
}`;
      }

      // Each mode only generates the mask-distance function it actually calls.
      // Previously both variants were always emitted, so the unused one still
      // added a GLSL function plus its uniform arrays to the shader.
      const isLegacyMode = this.glslEvaluationMode === 'legacy';
      const maskDistFnName = isLegacyMode
        ? this._maskDistanceGLSL(hostNode, targetMask, maskCacheKey)
        : null;

      // 'hseg'-mode-only: the mask's sample positions are local
      // pre-transform coordinates, never folded — fold them into the
      // representative tile the SAME way the query point is, so a stroke
      // painted more than one period away actually matches. Kept
      // SEPARATE from maskDistFnName above, which 'legacy' mode's own
      // (frozen, double-fold-prone) formula below still uses unchanged.
      const hsegTargetMask = useTilingHSEGForGLSL
        ? foldMaskSamplesForTiling(targetMask, tilingFoldFnForGLSL)
        : maskToParentSpace(targetMask, hostNode.transform);
      const hsegMaskCacheKey = useTilingHSEGForGLSL ? `${maskCacheKey}:tileFold` : `${maskCacheKey}:parent`;
      const hsegMaskDistFnName = isLegacyMode
        ? null
        : this._maskDistanceGLSL(hostNode, hsegTargetMask, hsegMaskCacheKey);

      if (this.glslEvaluationMode === 'hseg') {
        // Build the REAL HSEG stroke-relief tree via the SAME production
        // function NodeEvaluator.js's CPU no-guest branch calls
        // (buildStrokeReliefGeometryNode / buildStrokeReliefChildAndRegion)
        // — not a second, hand-rolled construction sourced directly from
        // node.params. hostSDF is a stub where a real one can't cheaply be
        // resolved: the tree is only normalize()'d here, never evaluated,
        // and normalize() never calls .geometry()/.test(), only ever
        // reads each node's .semantic tag.
        const strokeParams = {
          operation: p.operation ?? 'emboss', width: p.width, depth: p.depth,
          edgeSoftness: p.edgeSoftness, seamSmoothness: p.seamSmoothness,
        };
        // Resolve the REAL CPU host function via a throwaway local
        // evaluator. NOTE: for a tiling host this intentionally resolves
        // the SELF-FOLDING evaluator (NodeEvaluator's own tilingNode
        // case) — fine here, since this function is never actually
        // called; only its identity as "a real callable" matters for the
        // (unused) hostAdapter wiring below.
        let realHostFn = _hsegStubSDF;
        try {
          const tempEval = new NodeEvaluator(this.graph);
          const hostEvalResult = edgeH ? tempEval.evaluate(edgeH.fromNode) : null;
          const fn = hostEvalResult?.sdf || hostEvalResult?.result;
          if (typeof fn === 'function') realHostFn = fn;
        } catch (e) { /* fall through — keep stub */ }

        const sourceDescriptor = { hostNodeId: hostNode?.id ?? null, regionId: node.params.regionId ?? 0 };

        let strokeIR = null;
        let hostFnNameForEmission = hostFn;      // default: non-tiling — unchanged
        let tilingFoldGLSLForEmission = null;    // default: non-tiling — no fold prelude

        try {
          if (useTilingHSEGForGLSL) {
            // Task 3.4 fix, mirroring Task 3.3's identical CPU-side fix:
            // wrap the relief child+region as a child of a periodicFold-
            // tagged host node (buildPeriodicFoldHostNode), built from
            // the tiling node's OWN 'sdf' input — the UNFOLDED base
            // shape — rather than folding a second time and then calling
            // the tiling node's ALREADY-self-folding function (the bug
            // this fixes; see periodicFoldGeometry.js's and
            // glslPeriodicFoldBackend.js's own headers).
            const { node: reliefNode, region: reliefRegion } =
              buildStrokeReliefChildAndRegion(realHostFn, hsegTargetMask, strokeParams, sourceDescriptor);
            const foldedHostNode = buildPeriodicFoldHostNode(realHostFn, hostNode.params, [{ node: reliefNode, region: reliefRegion }], 8);
            const periodicEvaluatorFn = buildPeriodicFoldRoot(foldedHostNode, realHostFn);
            strokeIR = normalize(periodicEvaluatorFn._hsegTree);
            analyzeDifferential(strokeIR);
            analyzeBounds(strokeIR);
            analyzeCSE(strokeIR);

            // Read the fold's own tagged parameters back OFF THE IR — the
            // actual "renderer consumes IR" step for the fold itself.
            const foldIRParams = strokeIR?.children?.[0]?.node?.mapper?.parameters;
            tilingFoldGLSLForEmission = tilingHostTransformPrefixGLSL + (foldIRParams
              ? emitPeriodicFoldGLSL(foldIRParams, this._hsegGlslCtx)
              : this._buildTilingFoldGLSL(hostNode)); // fallback if the IR pass failed — keep rendering rather than blank out
            hostFnNameForEmission = baseHostFnForTilingHSEG;
          } else {
            const strokeEvaluator = buildStrokeReliefGeometryNode(realHostFn, hsegTargetMask, strokeParams, sourceDescriptor);
            strokeIR = normalize(strokeEvaluator._hsegTree);
            analyzeDifferential(strokeIR);
            analyzeBounds(strokeIR);
            analyzeCSE(strokeIR);
          }
        } catch (e) {
          console.error(`GLSLEvaluator: HSEG stroke-relief compiler passes failed for embedNode ${node.id} — ${e.message}`);
          if (useTilingHSEGForGLSL) {
            tilingFoldGLSLForEmission = tilingHostTransformPrefixGLSL + this._buildTilingFoldGLSL(hostNode);
            hostFnNameForEmission = baseHostFnForTilingHSEG;
          }
        }
        this._lastEmbedHSEGIR = this._lastEmbedHSEGIR || new Map();
        this._lastEmbedHSEGIR.set(node.id, strokeIR);

        // Structural fields read straight off the normalized IR's tagged
        // geometry (kind 'strokeRelief'). Under useTilingHSEGForGLSL the
        // relief node sits one level deeper (behind the periodicFold
        // host), so the lookup path differs between the two branches.
        const reliefIRNode = useTilingHSEGForGLSL
          ? strokeIR?.children?.[0]?.node?.children?.[0]?.node
          : strokeIR?.children?.[0]?.node;
        const irGeom = reliefIRNode?.geometry?.parameters ?? strokeParams;

        return tilingHostWrapperGLSL + emitStrokeReliefGLSL({
          nodeId: node.id, fnName: fn, hostFnName: hostFnNameForEmission, tilingFoldGLSL: tilingFoldGLSLForEmission,
          operation: irGeom.operation ?? 'emboss', width: irGeom.width, depth: irGeom.depth,
          edgeSoftness: irGeom.edgeSoftness, seamSmoothness: irGeom.seamSmoothness,
          maskDistFnName: hsegMaskDistFnName,
        }, this._hsegGlslCtx);
      }

      const opStroke = p.operation ?? 'emboss';
      const wStroke = this._uniformFloat(node, 'embedStrokeWidth', Math.max(p.width ?? 0.06, 1e-4));
      const dStroke = this._uniformFloat(node, 'embedDepth', Math.max(p.depth ?? 0.08, 1e-4));
      const softStroke = Math.min(Math.max(p.edgeSoftness ?? 0.15, 0), 0.9);
      const seamStroke = this._uniformFloat(node, 'embedStrokeSeamSm', p.seamSmoothness ?? 0);

      const combineCallStroke = opStroke === 'engrave'
        ? `(-rUnion(-dHost, relief, ${seamStroke}))`
        : `rUnion(dHost, relief, ${seamStroke})`;

      const wStrokeNum = Math.max(p.width ?? 0.06, 1e-4);
      const coreRNum = wStrokeNum * (1 - softStroke);
      const coreRVal = this._uniformFloat(node, 'embedStrokeCoreR2', coreRNum);

      return `// embedNode ${node.id}  (${opStroke}, no-guest stroke relief)
float ${fn}(vec3 p) {
  vec3 foldedP = p;
${tilingFoldGLSL ? tilingFoldGLSL : ''}
  float dHost = ${hostFn}(${tilingFoldGLSL ? 'foldedP' : 'p'});
  float rejectBeyond = ${wStroke} + ${dStroke};
  if (abs(dHost) >= rejectBeyond) return dHost;
  float dist = ${maskDistFnName}(${tilingFoldGLSL ? 'foldedP' : 'p'});
  if (dist >= rejectBeyond) return dHost;
  float relief = max(dist - ${wStroke}, abs(dHost) - ${dStroke});
  float combined = ${combineCallStroke};
  float edgeW = 1.0;
  if (dist > ${coreRVal}) {
    float x = min(1.0, (dist - ${coreRVal}) / max(${wStroke} - ${coreRVal}, 1e-4));
    edgeW = 1.0 - x*x*(3.0-2.0*x);
  }
  return dHost + (combined - dHost) * edgeW;
}`;
    }

    // ── GUEST-PROJECTION PATH: per-guest resolution ─────────────────────
    // ONE NodeEvaluator shared across every guest's frame-field sampling
    // (unchanged — still needed the first time a frame field isn't yet
    // cached in RegionRegistry). It is NO LONGER used for bounds
    // derivation — see below.
    const sharedTempEval = new NodeEvaluator(this.graph);
    const guestConfigsParam = Array.isArray(p.guestConfigs) ? p.guestConfigs : [];

    // Real HSEG {node,region} pairs, one per guest, in the SAME order as
    // perGuest below (both built in the same .map() pass, one push per
    // guest that isn't skipped) — collected so the tree built from them
    // is a genuine GeometryNode tree the compiler can normalize()/analyze,
    // not a description reconstructed after the fact from perGuest's
    // flat fields.
    const guestChildPairs = [];

    const perGuest = guestEdges.map((edge, i) => {
      const guestFnName = this._fnName(edge.fromNode);
      const cfg = guestConfigsParam[i] ?? (i === 0 ? {
        mode: useMaskFrames ? 'mask' : 'anchor',
        anchorX: p.anchorX, anchorY: p.anchorY, anchorZ: p.anchorZ,
        regionId: node.params.regionId ?? 0,
      } : { mode: 'anchor', anchorX: 0, anchorY: 0, anchorZ: 0 });

      if (cfg.mode !== 'anchor' && cfg.mode !== 'mask') {
        console.warn(`embedNode ${node.id}: guestConfigs[${i}].mode must be 'anchor' or 'mask' (got ${JSON.stringify(cfg.mode)}) — skipping this guest in GLSL.`);
        return null;
      }

      const gParams = {
        operation: cfg.operation ?? p.operation ?? 'emboss',
        regionSize: cfg.regionSize ?? (p.regionSize ?? 1.0),
        depth: cfg.depth ?? (p.depth ?? 0.3),
        edgeSoftness: cfg.edgeSoftness ?? (p.edgeSoftness ?? 0.25),
        seamSmoothness: cfg.seamSmoothness ?? (p.seamSmoothness ?? 0),
      };

      // Per-GUEST cache key (`node.id:g${i}`) — NOT node.id alone. Reusing
      // one cache key across multiple guests on the same embed node would
      // mean guest 1's frame field silently overwrites/reuses guest 0's
      // cached entry, exactly the bug already found and fixed once on the
      // CPU side (NodeEvaluator's own _embedRegionIds keying) — same fix,
      // applied here for the identical reason.
      const glslCacheKey = `${node.id}:g${i}`;

      if (cfg.mode === 'mask') {
        const gMaskRaw = (cfg.regionId ?? 0) > 0
          ? (hostNode?.regions?.find(r => r.id === cfg.regionId) ?? null)
          : hostNode?.mask;
        if (!maskHasContent(gMaskRaw)) return null; // nothing painted for THIS guest — skip it, don't throw

        // Gated on ACTUAL mode, same reasoning as the anchor-mode fix
        // above — this must never change what 'legacy' mode emits.
        const useLocalTilingSpaceMask = this.glslEvaluationMode === 'hseg' && useTilingHSEGForGLSL;

        // CORRECTED: gMaskRaw's sample positions are LOCAL, PRE-FOLD
        // coordinates (masks are always recorded in a node's own local
        // space — see NodeEvaluator._applyNodeTransform's identical mask-
        // query convention) but were never folded into the representative
        // tile. Fold them here, the same way the no-guest stroke-relief
        // path already does via foldMaskSamplesForTiling. hostTransform is
        // set to null in that case: a folded-space host has no "parent
        // space" of its own left to forward-project frames into — see
        // _buildLocalTilingBaseSDF's own header for the matching reasoning
        // on the host-function side.
        const gMask = useLocalTilingSpaceMask
          ? foldMaskSamplesForTiling(gMaskRaw, tilingFoldFnForGLSL)
          : maskToParentSpace(gMaskRaw, hostNode.transform);
        const hostTransform = null;   // either way the mask is now in the space the host function works in

        let maskFootprintRadius = 0;
        {
          let mcx = 0, mcy = 0, mcz = 0;
          gMask.samples.forEach(s => { mcx += s.x; mcy += s.y; mcz += s.z; });
          const sN = gMask.samples.length || 1;
          mcx /= sN; mcy /= sN; mcz /= sN;
          let maxDist = 0;
          gMask.samples.forEach(s => {
            const dx = s.x - mcx, dy = s.y - mcy, dz = s.z - mcz;
            const d = Math.sqrt(dx*dx + dy*dy + dz*dz);
            if (d > maxDist) maxDist = d;
          });
          const domePad = computeMaskDomeRadius(gMask.samples, gMask.falloffRadius);
          // hostScale forward-multiply is a no-op here under
          // useLocalTilingSpaceMask (hostTransform is null) — folded mask
          // samples already live in the SAME local units tilingBaseSDF/
          // foldedP use, matching computeMaskFootprintRadius's own
          // null-hostTransform convention.
          const hostScale = Math.abs(hostTransform?.scale ?? 1);
          maskFootprintRadius = (maxDist + domePad) * (hostScale > 1e-6 ? hostScale : 1);
        }

        const rawFrames = deriveEmbedFramesFromMask(gMask, 3); // capped for GLSL — see GLSL_EMBED_MAX_FRAMES
        const frames = (hostTransform && !isIdentityTransform(hostTransform))
          ? rawFrames.map(f => _transformFrameToHostParentSpaceGLSL(f, hostTransform))
          : rawFrames;
        const bandwidth = defaultFrameBandwidth(Math.max(maskFootprintRadius, 1e-4), frames.length);
        const userScale = gMask.mode === 'curvatureFlood' ? Math.max(gParams.regionSize ?? 1.0, 0.05) : 1;
        const rs = Math.max(maskFootprintRadius * userScale, 1e-4);

        // Resolve REAL host/guest functions. Under useLocalTilingSpaceMask
        // the host function MUST be the LOCAL-space base (matching
        // tilingBaseSDF/foldedP) — never the host's self-folding/self-
        // transforming evaluator. Same reasoning as the anchor-mode fix.
        let realHostFn = _hsegStubSDF, realGuestFn = _hsegStubSDF;
        if (useLocalTilingSpaceMask) {
          const localHostFn = this._buildLocalTilingBaseSDF(hostNode, sharedTempEval);
          if (localHostFn) realHostFn = localHostFn;
        } else {
          try {
            const hostEvalResult = sharedTempEval.evaluate(edgeH.fromNode);
            const fn = hostEvalResult?.sdf || hostEvalResult?.result;
            if (typeof fn === 'function') realHostFn = fn;
          } catch (e) { /* fall through — keep stub */ }
        }
        try {
          const guestEvalResult = sharedTempEval.evaluate(edge.fromNode);
          const fn = guestEvalResult?.sdf || guestEvalResult?.result;
          if (typeof fn === 'function') realGuestFn = fn;
        } catch (e) { /* fall through — keep stub */ }

        const callContext = { originalPoint: { x: 0, y: 0, z: 0 }, cs: [], t: this._time };
        const { node: guestNode, region: guestRegion } = buildMaskEmbedChildAndRegion(
          realHostFn, realGuestFn, gMask, hostTransform, gParams, callContext,
          { frames, bandwidth, rs, maskFootprintRadius },
          { hostNodeId: hostNode?.id ?? null, regionId: cfg.regionId ?? 0 }
        );
        guestChildPairs.push({ node: guestNode, region: guestRegion });
        const regionBounds = deriveRegionBounds(guestRegion.bounds());

        return {
          guestFnName, regionKind: 'maskGuestProjectionEquivalence',
          operation: gParams.operation, depth: gParams.depth, edgeSoftness: gParams.edgeSoftness, seamSmoothness: gParams.seamSmoothness,
          regionSizeValue: rs, glslFrames: frames, glslBandwidth: bandwidth, regionBounds,
          maskWeight: { isFlood: gMask.mode === 'curvatureFlood', hostNode, mask: gMask, cacheKey: `${glslCacheKey}:mask` },
        };
      }

      // anchor mode
      const anchor = { x: cfg.anchorX ?? 0, y: cfg.anchorY ?? 0, z: cfg.anchorZ ?? 0 };
      const rawRs = gParams.regionSize ?? 1.0;

      // CORRECTED — see this file's _buildLocalTilingBaseSDF header: sample
      // frames in the SAME local, already-folded space foldedP lives in,
      // not world space against the host's self-transforming/self-folding
      // evaluator. regionSize converts to local units (÷ scale) since it
      // gates a POSITION-space distance; depth does not (it gates the
      // VALUE-space dHost, already re-scaled by the value wrapper).
      // GATED ON MODE, not just host type — useTilingHSEGForGLSL alone is
      // a structural fact (host IS a tiling node), true regardless of
      // this.glslEvaluationMode. Without the mode check, this branch
      // silently fed LOCAL-space frames and a divided-by-scale regionSize
      // into perGuest, which 'legacy' mode's own fallback codegen below
      // ALSO reads (g0.glslFrames / g0.regionSizeValue) — but that
      // fallback still calls the self-folding hostFn with the OLD
      // double-fold prelude, a different space entirely. That silently
      // changed what 'legacy' mode rendered for any tiling+anchor-guest
      // scene, defeating the entire point of keeping legacy frozen as a
      // rollback reference. Found by re-tracing this code, not by a
      // failing test — no render comparison had exercised 'legacy' mode
      // specifically after this fix landed.
      const useLocalTilingSpaceAnchor = this.glslEvaluationMode === 'hseg' && useTilingHSEGForGLSL;
      let frames, bandwidth, effectiveAnchor;
      if (useLocalTilingSpaceAnchor) {
        const localHostFn = this._buildLocalTilingBaseSDF(hostNode, sharedTempEval);
        const anchorPre = applyInverseTransform3D(anchor, hostNode.transform); // tile-local, BEFORE the fold
        const localAnchor = tilingFoldFnForGLSL(anchorPre);
        const rawTilingScale = hostNode.transform?.scale ?? 1;
        const safeTilingScale = Math.abs(rawTilingScale) > 1e-6 ? rawTilingScale : 1e-6;
        const localRs = rawRs / safeTilingScale;
        gParams.regionSize = localRs; // keep the baked regionSize uniform consistent with these LOCAL-space frames
        const result = this._computeEmbedFrameField(
          edgeH.fromNode, localAnchor, localRs, glslCacheKey, sharedTempEval, localHostFn
        );
        frames = result.frames; bandwidth = result.bandwidth;
        effectiveAnchor = localAnchor;

        // Certified seam diagnostic (see certifySeamClearance for the guarantee). The
        // fold-defined host has no continuation across a cell seam, so a decoration
        // whose support crosses a seam where the host surface exists is truncated.
        // Warns unless the search CERTIFIES clearance. Results are memoized.
        if (localHostFn) {
          const mapperInfo = this._resolveMapperInfo(hostNode, 'mapper');
          const lipschitz = Math.abs(safeTilingScale) * (mapperInfo ? (mapperInfo.lipschitz ?? Infinity) : 1);
          const baseEdgeForKey = this.graph.getIncomingEdge(hostNode.id, 'sdf');
          const cert = certifySeamClearance({
            cacheKey: JSON.stringify({
              n: node.id, i, hp: hostNode.params, ht: hostNode.transform,
              bp: baseEdgeForKey ? this.graph.nodes.get(baseEdgeForKey.fromNode)?.params : null,
              a: anchor, c: frames.map(f => f.c0), bw: bandwidth, d: gParams.depth, L: lipschitz,
            }),
            foldFn: tilingFoldFnForGLSL, hostValueFn: localHostFn,
            anchorPre, localAnchor, frameCenters: frames.map(f => f.c0),
            bandwidth, depth: gParams.depth ?? 0.3, lipschitz,
          });
          if (cert.status !== 'clear') {
            warnOnce(
              `seam:${node.id}:${i}:${cert.status}`,
              `embedNode ${node.id} guest ${i}: could not certify that the decoration stays inside one tiling ` +
              `cell (${cert.status}${cert.reason ? ': ' + cert.reason : ''}). Where it crosses a seam over the host ` +
              `surface it is truncated. Move the anchor away from the cell edge or reduce regionSize.`
            );
          }
        }
      } else {
        const result = this._computeEmbedFrameField(
          edgeH.fromNode, anchor, rawRs, glslCacheKey, sharedTempEval
        );
        frames = result.frames; bandwidth = result.bandwidth;
        effectiveAnchor = anchor;
      }

      // Same reasoning as the mask-mode branch above — resolve REAL CPU
      // host/guest functions via the shared evaluator (near-zero extra
      // cost: the host was almost certainly already evaluated by
      // _computeEmbedFrameField just above).
      let realHostFn = _hsegStubSDF, realGuestFn = _hsegStubSDF;
      try {
        const hostEvalResult = sharedTempEval.evaluate(edgeH.fromNode);
        const fn = hostEvalResult?.sdf || hostEvalResult?.result;
        if (typeof fn === 'function') realHostFn = fn;
      } catch (e) { /* fall through — keep stub */ }
      try {
        const guestEvalResult = sharedTempEval.evaluate(edge.fromNode);
        const fn = guestEvalResult?.sdf || guestEvalResult?.result;
        if (typeof fn === 'function') realGuestFn = fn;
      } catch (e) { /* fall through — keep stub */ }

      const callContext = { originalPoint: { x: 0, y: 0, z: 0 }, cs: [], t: this._time };
      const { node: guestNode, region: guestRegion } = buildAnchorEmbedChildAndRegion(
        realHostFn, realGuestFn, effectiveAnchor, gParams, callContext,
        { frames, bandwidth },
        { hostNodeId: edgeH.fromNode }
      );
      guestChildPairs.push({ node: guestNode, region: guestRegion });
      const regionBounds = deriveRegionBounds(guestRegion.bounds());

      return {
        guestFnName, regionKind: 'guestProjectionEquivalence',
        operation: gParams.operation, depth: gParams.depth, edgeSoftness: gParams.edgeSoftness, seamSmoothness: gParams.seamSmoothness,
        regionSizeValue: gParams.regionSize ?? 1.0, glslFrames: frames, glslBandwidth: bandwidth, regionBounds,
        maskWeight: null,
      };
    }).filter(Boolean);

    if (perGuest.length === 0) {
      return `// embedNode ${node.id}  (all guests invalid/unpainted — passthrough)
float ${fn}(vec3 p) {
  return ${hostFn}(p);
}`;
    }

    // ── Build + normalize the real HSEG tree for THIS generate() call ────
    // This is the actual gap-closing step: analyzeDifferential/
    // analyzeBounds/analyzeCSE now run against a tree that structurally
    // matches what GLSL is about to emit (same guests, same regions, same
    // 'embedding'/'embedCombine' tags, and — Task 3.4 — the SAME
    // 'periodicFold' tag when the host is a tiling node), instead of only
    // ever seeing the CPU tree NodeEvaluator.js builds independently.
    let hsegRoot;
    let hostFnNameForEmission = hostFn;    // default: non-tiling — unchanged
    let tilingFoldGLSLForEmission = null;  // default: non-tiling — no fold prelude

    if (useTilingHSEGForGLSL) {
      // Task 3.4 fix, mirroring Task 3.3's identical CPU-side fix: wrap
      // guestChildPairs as children of a periodicFold-tagged host node,
      // built from the tiling node's OWN 'sdf' input — the UNFOLDED base
      // shape — instead of folding externally and then calling the
      // tiling node's ALREADY-self-folding generated function.
      const foldedHostNode = buildPeriodicFoldHostNode(_hsegStubSDF, hostNode.params, guestChildPairs, 8, hostNode.transform);
      const periodicRootEvaluator = buildPeriodicFoldRoot(foldedHostNode, _hsegStubSDF);
      hsegRoot = periodicRootEvaluator._hsegTree;
    } else {
      hsegRoot = createGeometryNode({
        geometry: _hsegStubSDF,
        children: guestChildPairs,
        semantic: { geometry: { kind: 'numericSDF', parameters: {} } },
      });
    }

    let hsegIR = null;
    try {
      hsegIR = normalize(hsegRoot);
      analyzeDifferential(hsegIR);
      analyzeBounds(hsegIR);
      analyzeCSE(hsegIR);

      if (useTilingHSEGForGLSL) {
        // Read the fold's own tagged parameters back OFF THE IR — the
        // actual "renderer consumes IR" step for the fold itself.
        // hsegIR.children[0] is the periodicFold-tagged foldedHostNode
        // (root's single child, gated by the always-active universal
        // region); its OWN children are the real guest siblings.
        const foldIRParams = hsegIR?.children?.[0]?.node?.mapper?.parameters;
        tilingFoldGLSLForEmission = tilingHostTransformPrefixGLSL + (foldIRParams
          ? emitPeriodicFoldGLSL(foldIRParams, this._hsegGlslCtx)
          : this._buildTilingFoldGLSL(hostNode));
        hostFnNameForEmission = baseHostFnForTilingHSEG;
      }
    } catch (e) {
      console.error(`GLSLEvaluator: HSEG compiler passes failed for embedNode ${node.id} — ${e.message}`);
      if (useTilingHSEGForGLSL) {
        tilingFoldGLSLForEmission = tilingHostTransformPrefixGLSL + this._buildTilingFoldGLSL(hostNode);
        hostFnNameForEmission = baseHostFnForTilingHSEG;
      }
    }
    this._lastEmbedHSEGIR = this._lastEmbedHSEGIR || new Map();
    this._lastEmbedHSEGIR.set(node.id, hsegIR);

    if (this.glslEvaluationMode === 'hseg') {      return tilingHostWrapperGLSL + emitEmbedGLSL({ nodeId: node.id, fnName: fn, hostFnName: hostFnNameForEmission, tilingFoldGLSL: tilingFoldGLSLForEmission, guests: perGuest }, this._hsegGlslCtx);      return emitEmbedGLSL({ nodeId: node.id, fnName: fn, hostFnName: hostFnNameForEmission, tilingFoldGLSL: tilingFoldGLSLForEmission, guests: perGuest }, this._hsegGlslCtx);
    }

    // ── LEGACY PATH (unchanged) — uses only perGuest[0], exactly the
    // single-guest behavior this method always had. Multiple guests are
    // an 'hseg'-mode-only capability for now — legacy keeps its
    // pre-existing "renders whichever guest resolved first" limitation,
    // documented earlier in this session, not silently fixed here.
    const g0 = perGuest[0];
    const embedMaskFnName = (g0.maskWeight && !g0.maskWeight.isFlood)
      ? this._maskFieldGLSL(g0.maskWeight.hostNode, g0.maskWeight.mask, g0.maskWeight.cacheKey)
      : null;

    const op = g0.operation;
    const depthVal = this._uniformFloat(node, 'embedDepth', g0.depth ?? 0.35);
    const edgeSoftnessVal = Math.min(Math.max(g0.edgeSoftness ?? 0.25, 0), 0.9);
    const innerFracVal = this._uniformFloat(node, 'embedInnerFrac', 1 - edgeSoftnessVal);
    const seamSm = this._uniformFloat(node, 'embedSeamSm', g0.seamSmoothness ?? 0);
    const rs = this._uniformFloat(node, 'embedRegionSize', g0.regionSizeValue);
    const hStr = this._f(g0.glslBandwidth);

    const MAX_EMBED_FRAMES = GLSL_EMBED_MAX_FRAMES;
    const frames = g0.glslFrames;
    const frameDecls = [];
    const blendTerms = [];
    for (let i = 0; i < MAX_EMBED_FRAMES; i++) {
      const f = frames[i] || { c0: { x: 1e6, y: 1e6, z: 1e6 }, T:{x:1,y:0,z:0}, B:{x:0,y:0,z:1}, N:{x:0,y:1,z:0}, Sxx: 0, Sxy: 0, Syy: 0 };
      frameDecls.push(`
  vec3 fc${i}  = ${this._f3(f.c0)};
  vec3 fT${i}  = ${this._f3(f.T)};
  vec3 fB${i}  = ${this._f3(f.B)};
  vec3 fN${i}  = ${this._f3(f.N)};
  float fSxx${i} = ${this._f(f.Sxx)};
  float fSxy${i} = ${this._f(f.Sxy)};
  float fSyy${i} = ${this._f(f.Syy)};`);
      blendTerms.push(`
  { vec3 dd = foldedP - fc${i};
    float dist = length(dd);
    float r = dist / ${hStr};
    float ww = r >= 1.0 ? 0.0 : (1.0-r)*(1.0-r)*(1.0-r)*(1.0-r)*(4.0*r+1.0);
    sumW  += ww;
    c0sum += ww * fc${i};
    Nsum  += ww * fN${i};
    Tsum  += ww * fT${i};
    Hrow0 += ww * vec3(
      fSxx${i}*fT${i}.x*fT${i}.x + fSyy${i}*fB${i}.x*fB${i}.x + 2.0*fSxy${i}*fT${i}.x*fB${i}.x,
      fSxx${i}*fT${i}.x*fT${i}.y + fSyy${i}*fB${i}.x*fB${i}.y + fSxy${i}*(fT${i}.x*fB${i}.y + fT${i}.y*fB${i}.x),
      fSxx${i}*fT${i}.x*fT${i}.z + fSyy${i}*fB${i}.x*fB${i}.z + fSxy${i}*(fT${i}.x*fB${i}.z + fT${i}.z*fB${i}.x)
    );
    Hrow1 += ww * vec3(
      fSxx${i}*fT${i}.x*fT${i}.y + fSyy${i}*fB${i}.x*fB${i}.y + fSxy${i}*(fT${i}.x*fB${i}.y + fT${i}.y*fB${i}.x),
      fSxx${i}*fT${i}.y*fT${i}.y + fSyy${i}*fB${i}.y*fB${i}.y + 2.0*fSxy${i}*fT${i}.y*fB${i}.y,
      fSxx${i}*fT${i}.y*fT${i}.z + fSyy${i}*fB${i}.y*fB${i}.z + fSxy${i}*(fT${i}.y*fB${i}.z + fT${i}.z*fB${i}.y)
    );
    Hrow2 += ww * vec3(
      fSxx${i}*fT${i}.x*fT${i}.z + fSyy${i}*fB${i}.x*fB${i}.z + fSxy${i}*(fT${i}.x*fB${i}.z + fT${i}.z*fB${i}.x),
      fSxx${i}*fT${i}.y*fT${i}.z + fSyy${i}*fB${i}.y*fB${i}.z + fSxy${i}*(fT${i}.y*fB${i}.z + fT${i}.z*fB${i}.y),
      fSxx${i}*fT${i}.z*fT${i}.z + fSyy${i}*fB${i}.z*fB${i}.z + 2.0*fSxy${i}*fT${i}.z*fB${i}.z
    );
    if (ww > bestW) { bestW = ww; bestC0 = fc${i}; bestN = fN${i}; bestT = fT${i}; bestB = fB${i}; bestSxx = fSxx${i}; bestSxy = fSxy${i}; bestSyy = fSyy${i}; }
  }`);
    }

    const blendCall = op === 'engrave'
      ? `(-rUnion(-dHost, dGuest, ${seamSm}))`
      : `rUnion(dHost, dGuest, ${seamSm})`;

    let aabbGuardGLSL = '';
    if (g0.regionBounds && g0.regionBounds.state === 'finite' && g0.regionBounds.box) {
      const b = g0.regionBounds.box;
      aabbGuardGLSL = `
  if (foldedP.x < ${this._f(b.minX)} || foldedP.x > ${this._f(b.maxX)} ||
      foldedP.y < ${this._f(b.minY)} || foldedP.y > ${this._f(b.maxY)} ||
      foldedP.z < ${this._f(b.minZ)} || foldedP.z > ${this._f(b.maxZ)}) return dHost;`;
    }

    return `// embedNode ${node.id}  (${op}, multi-frame: ${frames.length})${hostIsTiling ? '  [per-cell, tiling host]' : ''}
float ${fn}(vec3 p) {
  vec3 foldedP = p;
${tilingFoldGLSL ? tilingFoldGLSL : ''}
  float dHost = ${hostFn}(${tilingFoldGLSL ? 'foldedP' : 'p'});
  float absDHost = abs(dHost);

  if (absDHost >= ${depthVal}) return dHost;
${aabbGuardGLSL}

${frameDecls.join('\n')}

  float sumW = 0.0;
  vec3 c0sum = vec3(0.0);
  vec3 Nsum  = vec3(0.0);
  vec3 Tsum  = vec3(0.0);
  vec3 Hrow0 = vec3(0.0);
  vec3 Hrow1 = vec3(0.0);
  vec3 Hrow2 = vec3(0.0);
  float bestW = -1.0;
  vec3 bestC0 = fc0, bestN = fN0, bestT = fT0, bestB = fB0;
  float bestSxx = fSxx0, bestSxy = fSxy0, bestSyy = fSyy0;
${blendTerms.join('\n')}

  float lx, ly, lzCorrected;
  bool resolved = false;
  if (sumW > 1e-8) {
    vec3 c0b = c0sum / sumW;
    vec3 NbRaw = Nsum / sumW;
    float nLen = length(NbRaw);
    if (nLen > 1e-6) {
      vec3 Nb = NbRaw / nLen;
      vec3 Traw = Tsum / sumW;
      float tDotN = dot(Traw, Nb);
      vec3 Tb0 = Traw - tDotN * Nb;
      float tLen = length(Tb0);
      if (tLen < 1e-6) {
        vec3 helper = (abs(Nb.y) < 0.99) ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
        Tb0 = cross(helper, Nb);
        tLen = max(length(Tb0), 1e-6);
      }
      vec3 Tb = Tb0 / tLen;
      vec3 Bb = cross(Nb, Tb);

      mat3 Hb = mat3(Hrow0, Hrow1, Hrow2) / sumW;
      vec3 HT = Hb * Tb;
      vec3 HB = Hb * Bb;
      float Sxxb = dot(Tb, HT);
      float Syyb = dot(Bb, HB);
      float Sxyb = dot(Tb, HB);

      vec3 dd2 = foldedP - c0b;
      lx = dot(dd2, Tb);
      ly = dot(dd2, Bb);
      float lz = dot(dd2, Nb);
      float sag = 0.5 * (Sxxb*lx*lx + 2.0*Sxyb*lx*ly + Syyb*ly*ly);
      lzCorrected = lz - sag;
      resolved = true;
    }
  }
  if (!resolved) {
    vec3 dd2 = foldedP - bestC0;
    lx = dot(dd2, bestT);
    ly = dot(dd2, bestB);
    float lz = dot(dd2, bestN);
    float sag = 0.5 * (bestSxx*lx*lx + 2.0*bestSxy*lx*ly + bestSyy*ly*ly);
    lzCorrected = lz - sag;
  }

  float tangentialR2 = lx*lx + ly*ly;
  float tangentialR = sqrt(tangentialR2);
  if (tangentialR >= ${rs}) return dHost;

  float dGuest = ${g0.guestFnName}(vec3(lx, ly, lzCorrected));
  float embedded = ${blendCall};

  float innerR = ${rs} * ${innerFracVal};
  float innerD = ${depthVal} * ${innerFracVal};

  float wT = 1.0;
  if (tangentialR > innerR) {
    float x = (tangentialR - innerR) / (${rs} - innerR);
    wT = 1.0 - x*x*(3.0-2.0*x);
  }
  float wD = 1.0;
  if (absDHost > innerD) {
    float x = (absDHost - innerD) / (${depthVal} - innerD);
    wD = 1.0 - x*x*(3.0-2.0*x);
  }
  float w = wT * wD;
${embedMaskFnName ? `  w = ${embedMaskFnName}(${tilingFoldGLSL ? 'foldedP' : 'p'});` : ''}
  return embedded * w + dHost * (1.0 - w);
}`;
  }

  /**
   * Declares (once per generate() pass) the sampler and lookup functions for one baked distance volume, and registers its
   * texture in this.vecUniforms. Returns the GLSL function name: float vol_<key>(vec3 q), with q in the mesh's own (local)
   * space. Atlas layout and encoding: meshDistance.js, section 4.
   */
  _declareVolumeGLSL(assetId, vol) {
    const key = `${String(assetId).slice(0, 12)}_${vol.nx}x${vol.ny}x${vol.nz}`;
    const decls = this._maskFnDecls;
    if (!decls._vols) decls._vols = new Map();
    if (decls._vols.has(key)) return decls._vols.get(key);

    const lit = (v) => { const s = Number(v).toExponential(9); return v < 0 ? `(${s})` : s; };   // scale-safe float literal
    const fl = (n) => `${n}.0`;
    const samp = `u_vol_${key}`, fn = `vol_${key}`;
    const NX = fl(vol.nx), NY = fl(vol.ny), NZ = fl(vol.nz), TX = fl(vol.tilesX), W = fl(vol.width), H = fl(vol.height);
    const CELL = lit(vol.cell), RANGE = lit(vol.range), OX = lit(vol.origin[0]), OY = lit(vol.origin[1]), OZ = lit(vol.origin[2]);

    decls.push(`
// baked distance volume ${key}: ${vol.nx}x${vol.ny}x${vol.nz} lattice, band +-${vol.range}
uniform highp sampler2D ${samp};
float ${fn}_at(float i, float j, float k) {
  float ty = floor(k / ${TX});
  float tx = k - ty * ${TX};
  vec2 uv = (vec2(tx * ${NX} + i, ty * ${NY} + j) + 0.5) / vec2(${W}, ${H});
  vec4 c = texture2D(${samp}, uv);
  float hi = floor(c.r * 255.0 + 0.5);
  float lo = floor(c.g * 255.0 + 0.5);
  return ((hi * 256.0 + lo) / 65535.0 * 2.0 - 1.0) * ${RANGE};
}
float ${fn}(vec3 q) {
  vec3 g = (q - vec3(${OX}, ${OY}, ${OZ})) / ${CELL};
  vec3 gc = clamp(g, vec3(0.0), vec3(${NX} - 1.0, ${NY} - 1.0, ${NZ} - 1.0));
  float outside = length(g - gc) * ${CELL};
  if (outside > 0.0) return ${RANGE} + outside;   // a true lower bound; no texture reads needed
  vec3 f = min(floor(gc), vec3(${NX} - 2.0, ${NY} - 2.0, ${NZ} - 2.0));
  vec3 t = gc - f;
  float c000 = ${fn}_at(f.x,       f.y,       f.z);
  float c100 = ${fn}_at(f.x + 1.0, f.y,       f.z);
  float c010 = ${fn}_at(f.x,       f.y + 1.0, f.z);
  float c110 = ${fn}_at(f.x + 1.0, f.y + 1.0, f.z);
  float c001 = ${fn}_at(f.x,       f.y,       f.z + 1.0);
  float c101 = ${fn}_at(f.x + 1.0, f.y,       f.z + 1.0);
  float c011 = ${fn}_at(f.x,       f.y + 1.0, f.z + 1.0);
  float c111 = ${fn}_at(f.x + 1.0, f.y + 1.0, f.z + 1.0);
  return mix(mix(mix(c000, c100, t.x), mix(c010, c110, t.x), t.y),
             mix(mix(c001, c101, t.x), mix(c011, c111, t.x), t.y), t.z);
}`);
    this.vecUniforms.set(samp, { size: 'texture', data: vol.data, width: vol.width, height: vol.height });
    decls._vols.set(key, fn);
    return fn;
  }

  /** Mask function for a PARENT-space query point (blend, morph, noise gates). Its own cache key keeps it apart from the local-space one the mapper gate uses. */
  _maskFieldGLSLParent(hostNode, mask = hostNode.mask, key = hostNode.id) {
    return this._maskFieldGLSL(hostNode, maskToParentSpace(mask, hostNode.transform), `${key}:parent`);
  }

  /** Bake a vec3 as a GLSL literal. */
  _f3(v) { return `vec3(${this._f(v.x)}, ${this._f(v.y)}, ${this._f(v.z)})`; }

  /**
   * Return the GLSL function name for a node's baked mask field
   * (mask_<nodeId>), generating and queuing its declaration on first
   * request within this generate() call, and reusing the same name on
   * subsequent requests for the SAME node — a node's mask can be read
   * from more than one place (a masked mapper AND a masked embedNode
   * host in the same graph) without ever emitting a duplicate GLSL
   * function, which would be a compile error.
   *
   * Mirrors evaluateMaskAt() in surfaceMask.js EXACTLY — see that
   * function's header for why CPU and GLSL must agree here: the hard
   * topology-aware work (geodesic/curvature reasoning) already happened
   * at CPU bake time, so this is deliberately simple Euclidean/Wendland
   * blending over the already-baked samples, nothing more — same
   * fixed-slot-unroll pattern as _generateEmbedNode's frame array, for
   * the same GLSL-ES-1.0-has-no-non-const-array-indexing reason.
   *
   * @returns {string|null} the function name, or null if the node has no
   *   painted content — callers must treat null as "mask value is always
   *   0" and skip calling this a second time for the same node/call.
   */
  /**
   * Choose the GLSL fixed-slot array size for a node's baked mask. During
   * a LIVE drag ('euclidean' mode), returns whatever tier is already
   * cached for the node (or the smallest tier, before any commit has
   * happened) — the array size must never change mid-gesture, or every
   * mousemove would force a real shader recompile. Only once a stroke or
   * flood actually COMMITS (mode becomes 'geodesic' or 'curvatureFlood')
   * does this recompute and possibly grow the tier.
   */
  _resolveMaskGlslTier(hostNode, mask = hostNode.mask, cacheKey = hostNode.id) {
    const regionId = this._getOrCreateMaskRegion(hostNode.id, cacheKey);
    const region = this._regionRegistry.getRegion(regionId);

    if (mask?.mode === 'euclidean') {
      return region.derived.get('tier') ?? GLSL_MASK_TIERS[0];
    }

    region.setDefinition({
      mode: mask.mode,
      sampleCount: mask.samples?.length ?? 0,
      strokeBreaks: mask.strokeBreaks,
      strokeLengths: mask.strokeLengths,
    });

    return this._regionRegistry.getOrCompute(regionId, 'tier', null, () => {
      const desired = estimateDesiredMaskSampleCount(
        computeTotalArcLength(mask.samples, mask.strokeBreaks, mask.strokeLengths),
        (mask.strokeBreaks?.length ?? 0) + 1
      );
      const maxTier = GLSL_MASK_TIERS[GLSL_MASK_TIERS.length - 1];
      return GLSL_MASK_TIERS.find(t => t >= desired) ?? maxTier;
    });
  }

  _maskFieldGLSL(hostNode, mask = hostNode.mask, cacheKey = hostNode.id) {
    if (!maskHasContent(mask)) {
      return null;
    }
    if (this._maskFnCache.has(cacheKey)) return this._maskFnCache.get(cacheKey);

    // Sanitized once — used for EVERY generated GLSL identifier below
    // (function name + all uniform names), so two regions on the SAME
    // host (cacheKey differing per region) never collide on a GLSL name.
    // The default single-mask case (cacheKey === hostNode.id, unchanged
    // from before Step 5) produces byte-identical names to every scene
    // that predates multi-region support.
    const safeKey = String(cacheKey).replace(/[^a-zA-Z0-9_]/g, '_');
    const uniformOwner = { id: safeKey };

    const fn = `mask_${safeKey}`;
    this._maskFnCache.set(cacheKey, fn);

    const GLSL_MASK_CAP = this._resolveMaskGlslTier(hostNode, mask, cacheKey);
    const isPath = mask.mode !== 'curvatureFlood';

    let samples, strokeBreaksDecimated;
    if (isPath) {
      const decimated = decimateOrderedPath(mask.samples, mask.strokeBreaks, GLSL_MASK_CAP, mask.strokeLengths);
      samples = decimated.samples;
      strokeBreaksDecimated = decimated.strokeBreaks;
    } else {
      samples = decimateSamples(mask.samples, GLSL_MASK_CAP);
      strokeBreaksDecimated = [];
    }

    const radius  = this._uniformFloat(uniformOwner, 'maskRadius',  computeMaskDomeRadius(samples, mask.falloffRadius));
    const nThresh = this._uniformFloat(uniformOwner, 'maskNThresh', 1 - (mask.normalThreshold ?? -1));

    if (samples.length === 0) {
      this._maskFnDecls.push(`// mask ${fn} (empty)\nfloat ${fn}(vec3 p) { return 0.0; }`);
      return fn;
    }

    let bcx = 0, bcy = 0, bcz = 0;
    samples.forEach(s => { bcx += s.x; bcy += s.y; bcz += s.z; });
    bcx /= samples.length; bcy /= samples.length; bcz /= samples.length;
    let maxSpread = 0;
    samples.forEach(s => {
      const d = Math.hypot(s.x - bcx, s.y - bcy, s.z - bcz);
      if (d > maxSpread) maxSpread = d;
    });
    const boundCx = this._uniformFloat(uniformOwner, 'maskBoundCx', bcx);
    const boundCy = this._uniformFloat(uniformOwner, 'maskBoundCy', bcy);
    const boundCz = this._uniformFloat(uniformOwner, 'maskBoundCz', bcz);
    const boundSpread = this._uniformFloat(uniformOwner, 'maskBoundSpread', maxSpread);

    const posName    = `u_${safeKey}_maskPos`;
    const normName   = `u_${safeKey}_maskN`;
    const weightName = `u_${safeKey}_maskW`;
    const breakName  = `u_${safeKey}_maskBreak`;
    const countName  = `u_${safeKey}_maskCount`;

    const posArr    = new Float32Array(GLSL_MASK_CAP * 3);
    const normArr   = new Float32Array(GLSL_MASK_CAP * 3);
    const weightArr = new Float32Array(GLSL_MASK_CAP);
    const breakArr  = new Float32Array(GLSL_MASK_CAP);
    const breakSet  = new Set(strokeBreaksDecimated);
    samples.forEach((s, i) => {
      posArr[i * 3]     = s.x;
      posArr[i * 3 + 1] = s.y;
      posArr[i * 3 + 2] = s.z;
      normArr[i * 3]     = s.nx;
      normArr[i * 3 + 1] = s.ny;
      normArr[i * 3 + 2] = s.nz;
      weightArr[i] = s.w ?? 1;
      breakArr[i]  = breakSet.has(i) ? 1 : 0;
    });
    this.vecUniforms.set(posName,    { data: posArr,    size: 3 });
    this.vecUniforms.set(normName,   { data: normArr,   size: 3 });
    this.vecUniforms.set(weightName, { data: weightArr, size: 1 });
    this.vecUniforms.set(breakName,  { data: breakArr,  size: 1 });
    this.intUniforms.set(countName, samples.length);

    if (isPath) {
      this._maskFnDecls.push(`
// mask ${fn}  (host ${hostNode.id}, PATH/stroke — up to ${GLSL_MASK_CAP} samples)
uniform vec3  ${posName}[${GLSL_MASK_CAP}];
uniform vec3  ${normName}[${GLSL_MASK_CAP}];
uniform float ${weightName}[${GLSL_MASK_CAP}];
uniform float ${breakName}[${GLSL_MASK_CAP}];
uniform int   ${countName};
float ${fn}(vec3 p) {
  if (length(p - vec3(${boundCx}, ${boundCy}, ${boundCz})) > ${boundSpread} + ${radius}) return 0.0;
  float sumW = 0.0;
  float sumWeighted = 0.0;
  float missProduct = 1.0;
  for (int i = 0; i < ${GLSL_MASK_CAP}; i++) {
    if (i >= ${countName}) break;
    bool isStart = (i == 0) || (${breakName}[i] > 0.5);
    bool isEnd = (i == ${countName} - 1);
    if (!isEnd && (i + 1 < ${GLSL_MASK_CAP}) && ${breakName}[i + 1] > 0.5) isEnd = true;

    if (isStart && isEnd) {
      vec3 dd = p - ${posName}[i];
      float dist = length(dd);
      if (dist < ${radius}) {
        float r = dist / ${radius};
        float wl = (1.0-r)*(1.0-r)*(1.0-r)*(1.0-r)*(4.0*r+1.0);
        float nDot = dist > 1e-6 ? dot(dd, ${normName}[i]) / dist : 0.0;
        float foldGate = ${nThresh} >= 1.0 ? 1.0 : 1.0 - smoothstep(${nThresh} - 0.15, ${nThresh}, abs(nDot));
        float wlg = wl * foldGate;
        sumW += wlg; sumWeighted += wlg * ${weightName}[i]; missProduct *= (1.0 - wlg);
      }
    } else if (!isEnd) {
      vec3 a = ${posName}[i];
      vec3 b = ${posName}[i + 1];
      vec3 ab = b - a;
      float abLenSq = dot(ab, ab);
      vec3 ap = p - a;
      float tt = abLenSq > 1e-10 ? clamp(dot(ap, ab) / abLenSq, 0.0, 1.0) : 0.0;
      vec3 c = a + ab * tt;
      vec3 dd = p - c;
      float dist = length(dd);
      if (dist < ${radius}) {
        vec3 na = ${normName}[i];
        vec3 nb = ${normName}[i + 1];
        vec3 ni = na + (nb - na) * tt;
        float nlen = max(length(ni), 1e-6);
        float nDot = dist > 1e-6 ? dot(dd, ni / nlen) / dist : 0.0;
        float foldGate = ${nThresh} >= 1.0 ? 1.0 : 1.0 - smoothstep(${nThresh} - 0.15, ${nThresh}, abs(nDot));
        float r = dist / ${radius};
        float wl = (1.0-r)*(1.0-r)*(1.0-r)*(1.0-r)*(4.0*r+1.0);
        float segW = ${weightName}[i] + (${weightName}[i+1] - ${weightName}[i]) * tt;
        float wlg = wl * foldGate;
        sumW += wlg; sumWeighted += wlg * segW; missProduct *= (1.0 - wlg);
      }
    }
  }
  if (sumW <= 1e-6) return 0.0;
  float envelope = 1.0 - missProduct;
  float localAverage = clamp(sumWeighted / sumW, 0.0, 1.0);
  return clamp(envelope * localAverage, 0.0, 1.0);
}`);
    } else {
      this._maskFnDecls.push(`
// mask ${fn}  (host ${hostNode.id}, FLOOD — up to ${GLSL_MASK_CAP} samples)
uniform vec3  ${posName}[${GLSL_MASK_CAP}];
uniform vec3  ${normName}[${GLSL_MASK_CAP}];
uniform float ${weightName}[${GLSL_MASK_CAP}];
uniform int   ${countName};
float ${fn}(vec3 p) {
  if (length(p - vec3(${boundCx}, ${boundCy}, ${boundCz})) > ${boundSpread} + ${radius}) return 0.0;
  float sumW = 0.0;
  float sumWeighted = 0.0;
  float missProduct = 1.0;
  for (int i = 0; i < ${GLSL_MASK_CAP}; i++) {
    if (i >= ${countName}) break;
    vec3 dd = p - ${posName}[i];
    float dist = length(dd);
    if (dist < ${radius}) {
      float r = dist / ${radius};
      float wl = (1.0-r)*(1.0-r)*(1.0-r)*(1.0-r)*(4.0*r+1.0);
      float nDot = dist > 1e-6 ? dot(dd, ${normName}[i]) / dist : 0.0;
      float foldGate = ${nThresh} >= 1.0 ? 1.0 : 1.0 - smoothstep(${nThresh} - 0.15, ${nThresh}, abs(nDot));
      float wlg = wl * foldGate;
      sumW += wlg;
      sumWeighted += wlg * ${weightName}[i];
      missProduct *= (1.0 - wlg);
    }
  }
  if (sumW <= 1e-6) return 0.0;
  float envelope = 1.0 - missProduct;
  float localAverage = clamp(sumWeighted / sumW, 0.0, 1.0);
  return clamp(envelope * localAverage, 0.0, 1.0);
}`);
    }

    return fn;
  }

  /**
   * GLSL counterpart of surfaceMask.js's evaluateMaskDistance — returns a
   * TRUE minimum distance to the stroke path (or 1e6 if out of range),
   * not a kernel-weighted coverage value. See that function's header for
   * the full rationale.
   */
  _maskDistanceGLSL(hostNode, mask = hostNode.mask, cacheKey = hostNode.id) {
    if (!maskHasContent(mask)) return null;
    if (!this._maskDistFnCache) this._maskDistFnCache = new Map();
    if (this._maskDistFnCache.has(cacheKey)) return this._maskDistFnCache.get(cacheKey);

    const safeKey = String(cacheKey).replace(/[^a-zA-Z0-9_]/g, '_');
    const uniformOwner = { id: safeKey };

    const fn = `maskDist_${safeKey}`;
    this._maskDistFnCache.set(cacheKey, fn);

    const GLSL_MASK_CAP = this._resolveMaskGlslTier(hostNode, mask, cacheKey);
    const decimated = decimateOrderedPath(mask.samples, mask.strokeBreaks, GLSL_MASK_CAP, mask.strokeLengths);
    const samples = decimated.samples;
    const strokeBreaksDecimated = decimated.strokeBreaks;

    const radius  = this._uniformFloat(uniformOwner, 'maskDistRadius', computeMaskDomeRadius(samples, mask.falloffRadius));
    const nThresh = this._uniformFloat(uniformOwner, 'maskDistNThresh', 1 - (mask.normalThreshold ?? -1));

    if (samples.length === 0) {
      this._maskFnDecls.push(`// maskDist ${fn} (empty)\nfloat ${fn}(vec3 p) { return 1e6; }`);
      return fn;
    }

    let bcx=0,bcy=0,bcz=0;
    samples.forEach(s => { bcx+=s.x; bcy+=s.y; bcz+=s.z; });
    bcx/=samples.length; bcy/=samples.length; bcz/=samples.length;
    let maxSpread = 0;
    samples.forEach(s => { const d = Math.hypot(s.x-bcx, s.y-bcy, s.z-bcz); if (d>maxSpread) maxSpread=d; });
    const boundCx = this._uniformFloat(uniformOwner, 'maskDistBoundCx', bcx);
    const boundCy = this._uniformFloat(uniformOwner, 'maskDistBoundCy', bcy);
    const boundCz = this._uniformFloat(uniformOwner, 'maskDistBoundCz', bcz);
    const boundSpread = this._uniformFloat(uniformOwner, 'maskDistBoundSpread', maxSpread);

    const posName   = `u_${safeKey}_mdPos`;
    const normName  = `u_${safeKey}_mdN`;
    const breakName = `u_${safeKey}_mdBreak`;
    const countName = `u_${safeKey}_mdCount`;

    const posArr   = new Float32Array(GLSL_MASK_CAP * 3);
    const normArr  = new Float32Array(GLSL_MASK_CAP * 3);
    const breakArr = new Float32Array(GLSL_MASK_CAP);
    const breakSet = new Set(strokeBreaksDecimated);
    samples.forEach((s,i) => {
      posArr[i*3]=s.x; posArr[i*3+1]=s.y; posArr[i*3+2]=s.z;
      normArr[i*3]=s.nx; normArr[i*3+1]=s.ny; normArr[i*3+2]=s.nz;
      breakArr[i] = breakSet.has(i) ? 1 : 0;
    });
    this.vecUniforms.set(posName,   { data: posArr,   size: 3 });
    this.vecUniforms.set(normName,  { data: normArr,  size: 3 });
    this.vecUniforms.set(breakName, { data: breakArr, size: 1 });
    this.intUniforms.set(countName, samples.length);

    this._maskFnDecls.push(`
// maskDist ${fn}  (host ${hostNode.id}, true min distance)
uniform vec3  ${posName}[${GLSL_MASK_CAP}];
uniform vec3  ${normName}[${GLSL_MASK_CAP}];
uniform float ${breakName}[${GLSL_MASK_CAP}];
uniform int   ${countName};
float ${fn}(vec3 p) {
  if (length(p - vec3(${boundCx}, ${boundCy}, ${boundCz})) > ${boundSpread} + ${radius}) return 1e6;
  float best = 1e6;
  for (int i = 0; i < ${GLSL_MASK_CAP}; i++) {
    if (i >= ${countName}) break;
    bool isStart = (i == 0) || (${breakName}[i] > 0.5);
    bool isEnd = (i == ${countName} - 1);
    if (!isEnd && (i + 1 < ${GLSL_MASK_CAP}) && ${breakName}[i + 1] > 0.5) isEnd = true;

    if (isStart && isEnd) {
      vec3 dd = p - ${posName}[i];
      float dist = length(dd);
      if (dist < ${radius} && dist < best) {
        float nDot = dist > 1e-6 ? dot(dd, ${normName}[i]) / dist : 0.0;
        bool pass = ${nThresh} >= 1.0 ? true : (abs(nDot) <= ${nThresh});
        if (pass) best = dist;
      }
    } else if (!isEnd) {
      vec3 a = ${posName}[i];
      vec3 b = ${posName}[i + 1];
      vec3 ab = b - a;
      float abLenSq = dot(ab, ab);
      vec3 ap = p - a;
      float tt = abLenSq > 1e-10 ? clamp(dot(ap, ab) / abLenSq, 0.0, 1.0) : 0.0;
      vec3 c = a + ab * tt;
      vec3 dd = p - c;
      float dist = length(dd);
      if (dist < ${radius} && dist < best) {
        vec3 na = ${normName}[i];
        vec3 nb = ${normName}[i + 1];
        vec3 ni = na + (nb - na) * tt;
        float nlen = max(length(ni), 1e-6);
        float nDot = dist > 1e-6 ? dot(dd, ni / nlen) / dist : 0.0;
        bool pass = ${nThresh} >= 1.0 ? true : (abs(nDot) <= ${nThresh});
        if (pass) best = dist;
      }
    }
  }
  return best;
}`);

    return fn;
  }

  /**
   * Self-corrects an embedNode's anchor onto the host's CURRENT surface,
   * via a few Newton iterations against a throwaway CPU NodeEvaluator over
   * the same graph. Only used at shader-generation time (i.e., not on
   * every frame) — cheap enough to run each time the graph changes, and
   * guarantees GLSL bakes the same corrected anchor the CPU evaluator
   * would independently arrive at.
   */
  
  /**
   * Compute the FIXED local frame (c0, T, B, N) at an embedNode's anchor —
   * the GLSL-generation-time counterpart to NodeEvaluator's CPU frame
   * computation. Refines the anchor onto the host's current surface (same
   * Newton iteration as before), then builds the tangent frame ONCE there
   * via a throwaway CPU evaluator. Re-runs whenever the shader source is
   * regenerated (any graph/param change), keeping GLSL and CPU visually
   * identical through resizes, moves, and rotations.
   */
  /**
   * BUGFIX: the previous version computed `curvature` locally but never
   * included it in this function's return object — `frame.curvature` at
   * the _generateEmbedNode call site was therefore always undefined, and
   * curvatureStr always baked as 0. GLSL's "curvature correction" has been
   * a silent no-op in every prior version despite matching CPU comments
   * claiming parity. Now returns Sxx/Sxy/Syy (Tier 1) instead — computed
   * in this SAME frame's (tangent,bitangent) basis, so they are guaranteed
   * aligned with the T0/B0 this function also returns, by construction.
   */
  /**
   * Fetch (creating on first use) the SurfaceRegion backing one embedNode's
   * frame field. cacheKey is the embedNode's own id — see this method's
   * caller and the constructor's SCOPE NOTE for why region identity is
   * still 1:1 with embedNode id in this pass, not yet shared across
   * embeds on the same host.
   */
  _getOrCreateEmbedRegion(hostNodeId, cacheKey) {
    const existingId = this._embedRegionIds.get(cacheKey);
    if (existingId != null && this._regionRegistry.getRegion(existingId)) {
      return existingId;
    }
    const region = this._regionRegistry.create(hostNodeId, 'embedAnchor', null);
    this._embedRegionIds.set(cacheKey, region.id);
    return region.id;
  }

  /**
   * Fetch (creating on first use) the SurfaceRegion backing one host
   * node's paint mask — the mask counterpart to _getOrCreateEmbedRegion
   * above. Unlike embed regions (keyed by the embedNode CONSUMING a
   * host), mask regions are keyed by the HOST ITSELF, since the mask
   * lives on the host and can be read by more than one consumer (a
   * masked mapper, a masked blend, an embedNode's paintedRegion path)
   * without needing separate identities per consumer.
   */
  _getOrCreateMaskRegion(hostNodeId, cacheKey = hostNodeId) {
    const existingId = this._maskRegionIds.get(cacheKey);
    if (existingId != null && this._regionRegistry.getRegion(existingId)) {
      return existingId;
    }
    // hostNodeId — the REAL host — is always what gets stored on the
    // SurfaceRegion itself, regardless of cacheKey. This is what keeps
    // destroyRegionsForNode's regionsForHost() cascade correct for
    // region-targeted masks too: it finds this region when the REAL host
    // is deleted, no matter how many regions/cacheKeys point at that host.
    const region = this._regionRegistry.create(hostNodeId, 'mask', null);
    this._maskRegionIds.set(cacheKey, region.id);
    return region.id;
  }

  /**
   * Destroy any SurfaceRegion this evaluator holds that is tied to a
   * node being removed from the graph — see NodeEvaluator's identical
   * method for the two-case rationale (Case A: nodeId as embed-region
   * CONSUMER via _embedRegionIds; Case B: nodeId as HOST, found via
   * regionsForHost()). GLSLEvaluator additionally has to scrub
   * _maskRegionIds in Case B: a node's OWN mask region has
   * hostNodeId === that same node's id (see _getOrCreateMaskRegion
   * above), so regionsForHost(nodeId) always returns it — there is no
   * separate "Case A for masks", since a mask has no consumer/host
   * split the way an embed does.
   */
  destroyRegionsForNode(nodeId) {
    // Case A — nodeId is an embedNode consumer.
    const ownEmbedRegionId = this._embedRegionIds.get(nodeId);
    if (ownEmbedRegionId != null) {
      this._regionRegistry.destroy(ownEmbedRegionId);
      this._embedRegionIds.delete(nodeId);
    }

    // Case B — nodeId is a host (covers its own mask region, and any
    // other embedNode's region built on top of it as host).
    this._regionRegistry.regionsForHost(nodeId).forEach(region => {
      this._regionRegistry.destroy(region.id);
      this._embedRegionIds.forEach((regionId, cacheKey) => {
        if (regionId === region.id) this._embedRegionIds.delete(cacheKey);
      });
      this._maskRegionIds.forEach((regionId, hostKey) => {
        if (regionId === region.id) this._maskRegionIds.delete(hostKey);
      });
    });
  }

  /**
   * @param {Function|null} [hostFnOverride] — when supplied, used in
   *   place of resolving hostNodeId's own evaluator via sharedEvaluator.
   *   This is what lets a tiling-host caller supply a LOCAL-space base
   *   function (see _buildLocalTilingBaseSDF) instead of the host's
   *   self-transforming/self-folding evaluator — otherwise frames would
   *   be sampled in a different coordinate space than the query point
   *   they're later compared against. See this file's own fix comments
   *   at the anchor-mode call site in _generateEmbedNode.
   */
  _computeEmbedFrameField(hostNodeId, anchor, regionSize, cacheKey, sharedEvaluator = null, hostFnOverride = null) {
    const hostNode = this.graph.nodes.get(hostNodeId);
    const regionId = this._getOrCreateEmbedRegion(hostNodeId, cacheKey);
    const region = this._regionRegistry.getRegion(regionId);
    // DEFINITION — "what region is this?" — anchor/regionSize define the
    // region itself, independent of the host's current geometry.
    // setDefinition is idempotent (see RegionRegistry.js) — calling it
    // every generate() pass with unchanged values is cheap and does not
    // clear the cache.
    region.setDefinition({ anchor, regionSize });

    // DEPENDENCIES — "what does it depend upon?" — the host's own
    // geometry state. KNOWN LIMITATION, carried over unchanged from the
    // previous Map-based version: this covers the host node's OWN
    // params/transform, not further-upstream nodes feeding it. If the
    // host is itself fed by another node (e.g. noiseDisplace over a
    // sphere) and you edit the upstream sphere without touching the host
    // or the embed's own anchor/regionSize, this cache can go briefly
    // stale. Acceptable for now; a full fix needs a graph-wide dirty
    // counter, unrelated to this migration.
    const dependencySnapshot = {
      hostParams: hostNode?.params, hostTransform: hostNode?.transform,
    };

    // DERIVED — "what have we already computed from it?" — the frame
    // field itself, memoized per-region by RegionRegistry.getOrCompute.
    return this._regionRegistry.getOrCompute(regionId, 'frameField', dependencySnapshot, () => {
      const fallbackFrames = [{
        c0: anchor, T: {x:1,y:0,z:0}, B: {x:0,y:0,z:1}, N: {x:0,y:1,z:0},
        Sxx: 0, Sxy: 0, Syy: 0,
      }];
      try {
        // Reuse the CALLER's evaluator when supplied (see
        // _generateEmbedNode, which now hoists ONE NodeEvaluator per
        // embed-node codegen call, shared with the bounds-derivation step
        // below) — falls back to constructing a throwaway one only if
        // this function is ever called standalone (e.g. from a test),
        // preserving the previous behavior for any caller that doesn't
        // supply one.
        let hostFn = hostFnOverride;
        if (!hostFn) {
          const tempEval = sharedEvaluator ?? new NodeEvaluator(this.graph);
          const hostResult = tempEval.evaluate(hostNodeId);
          hostFn = hostResult?.sdf || hostResult?.result;
        }
        if (typeof hostFn !== 'function') {
          return { frames: fallbackFrames, bandwidth: defaultFrameBandwidth(regionSize, 1) };
        }
        // GLSL-side cap: MUST match _generateEmbedNode's unroll width
        // (MAX_EMBED_FRAMES, sourced from this same GLSL_EMBED_MAX_FRAMES
        // constant) exactly. Previously this call passed no cap and so
        // received buildAdaptiveFrameField's own default (up to 6 frames)
        // while the shader only ever unrolled 3 of them — bandwidth below
        // is computed from frames.length, so the uncapped 6-frame result
        // produced a tighter Wendland kernel than the 3 frames actually
        // present in the shader, leaving gaps outside their support
        // radius (rendered as no embedding effect, not merely a coarser
        // one). This is a DELIBERATE divergence from the CPU path (see
        // frameField.js's module-header parity guarantee, which covers
        // identical buildAdaptiveFrameField ARGUMENTS, not identical
        // results across every consumer) — the same divergence already
        // exists, and is already correct, for the mask-derived frame path
        // just above (deriveEmbedFramesFromMask(mask, 6) on CPU vs
        // (mask, 3) here on GLSL).
        let frames;
        try {
          frames = buildAdaptiveFrameField(hostFn, anchor, regionSize, { maxFrames: GLSL_EMBED_MAX_FRAMES });
        } catch (e) {
          frames = fallbackFrames;
        }
        return { frames, bandwidth: defaultFrameBandwidth(regionSize, frames.length) };
      } catch (e) {
        return { frames: fallbackFrames, bandwidth: defaultFrameBandwidth(regionSize, 1) };
      }
    });
  }

    /**
   * Build a CPU-callable function for a tiling node's BASE shape (its own
   * 'sdf' input), with the same VALUE-only corrections NodeEvaluator's
   * tilingBaseSDF applies — isoOffset subtraction, the tiling node's own
   * mapper, its own scale — but NOT its transform or fold (those are
   * handled on the POINT side, by the caller, before this is invoked).
   * Used ONLY to sample real surface geometry for frame-field
   * construction in the SAME local, already-folded space the generated
   * GLSL's foldedP operates in. See this method's call site for the
   * "street address vs GPS coordinates" bug this fixes.
   *
   * @returns {Function|null} (pt, cs, t) => number, or null if nothing is
   *   wired to the tiling node's own 'sdf' input.
   */
  _buildLocalTilingBaseSDF(hostNode, evaluatorInstance) {
    const baseEdge = this.graph.getIncomingEdge(hostNode.id, 'sdf');
    if (!baseEdge) return null;
    let rawBaseFn;
    try {
      const baseResult = evaluatorInstance.evaluate(baseEdge.fromNode);
      rawBaseFn = baseResult?.sdf || baseResult?.result;
    } catch (e) { return null; }
    if (typeof rawBaseFn !== 'function') return null;

    const baseNodeT = this.graph.nodes.get(baseEdge.fromNode);
    const isCurveBase = !!baseNodeT && ['lineSegment', 'triangle', 'arc'].includes(baseNodeT.type);
    const iso = hostNode.params.isoOffset ?? (isCurveBase ? 0.15 : 0);

    const mapperEdge = this.graph.getIncomingEdge(hostNode.id, 'mapper');
    let tilingMapperFn = null;
    if (mapperEdge) {
      try { tilingMapperFn = evaluatorInstance.evaluate(mapperEdge.fromNode)?.mapper || null; }
      catch (e) { tilingMapperFn = null; }
    }

    const rawScale = hostNode.transform?.scale ?? 1;
    const safeScale = Math.abs(rawScale) > 1e-6 ? rawScale : 1e-6;

    return (pt, cs = [], t = 0) => {
      let d = rawBaseFn(pt, cs, t);
      if (iso !== 0) d -= iso;
      if (tilingMapperFn) d = tilingMapperFn(d, t, 0);
      return d * safeScale;
    };
  }

  /**
   * GLSL counterpart to NodeEvaluator._buildTilingFoldFn — emits inline
   * GLSL statements that fold `p` into `foldedP`, one lattice type at a
   * time. Kept separate from tilingNode's own _generate2DNode case (same
   * reasoning as the CPU side): both need slightly different surrounding
   * context, so a small amount of duplication here is simpler than a
   * forced shared abstraction.
   */
  _buildTilingFoldGLSL(tilingNode) {
    const p = tilingNode.params;
    const lattice = p.lattice ?? 'square';
    const pX = this._f(p.periodX ?? 3);
    const pY = this._f(p.periodY ?? 3);
    const oX = this._f(p.offsetX ?? 0);
    const oY = this._f(p.offsetY ?? 0);
    const finite = (p.extent ?? 'infinite') === 'finite';
    const hx = this._f(Math.floor(Math.round(p.countX ?? 3) / 2));
    const hy = this._f(Math.floor(Math.round(p.countY ?? 3) / 2));

    if (finite) {
      if (lattice === 'hexagonal' || lattice === 'triangular') {
        const div = lattice === 'triangular' ? '1.7320508' : '1.0';
        return `
  { float x = foldedP.x - ${oX}; float y = foldedP.y - ${oY};
    float p2=${pX}/${div};
    float a1x=p2; float a1y=0.0; float a2x=p2*0.5; float a2y=p2*0.8660254;
    float det=a1x*a2y-a1y*a2x;
    float u=(a2y*x-a2x*y)/det; float v=(-a1y*x+a1x*y)/det;
    float ru=clamp(floor(u+0.5),-${hx},${hx});
    float rv=clamp(floor(v+0.5),-${hy},${hy});
    foldedP.x = x-(ru*a1x+rv*a2x); foldedP.y = y-(ru*a1y+rv*a2y); }`;
      }
      if (lattice === 'brick') {
        return `
  { float x = foldedP.x - ${oX}; float y = foldedP.y - ${oY};
    float rowIdx=clamp(floor(y/${pY}+0.5),-${hy},${hy});
    float xOff=(mod(rowIdx,2.0)==0.0)?0.0:${pX}*0.5;
    float ix=clamp(floor((x+xOff)/${pX}+0.5),-${hx},${hx});
    foldedP.x = x-ix*${pX}-xOff; foldedP.y = y-rowIdx*${pY}; }`;
      }
      return `
  { float x = foldedP.x - ${oX}; float y = foldedP.y - ${oY};
    float ix=clamp(floor(x/${pX}+0.5),-${hx},${hx});
    float iy=clamp(floor(y/${pY}+0.5),-${hy},${hy});
    foldedP.x = x-ix*${pX}; foldedP.y = y-iy*${pY}; }`;
    }
    // Infinite lattices — same fold formulas as tilingNode's own
    // _generate2DNode case, just written into foldedP instead of x/y locals.
    if (lattice === 'hexagonal' || lattice === 'triangular') {
      const div = lattice === 'triangular' ? '1.7320508' : '1.0';
      return `
  { float x = foldedP.x - ${oX}; float y = foldedP.y - ${oY};
    float p2=${pX}/${div};
    float a1x=p2; float a1y=0.0; float a2x=p2*0.5; float a2y=p2*0.8660254;
    float det=a1x*a2y-a1y*a2x;
    float u=(a2y*x-a2x*y)/det; float v=(-a1y*x+a1x*y)/det;
    foldedP.x = x-(floor(u+0.5)*a1x+floor(v+0.5)*a2x);
    foldedP.y = y-(floor(u+0.5)*a1y+floor(v+0.5)*a2y); }`;
    }
    if (lattice === 'brick') {
      return `
  { float x = foldedP.x - ${oX}; float y = foldedP.y - ${oY};
    float row=floor(mod(y+${pY}*0.5,${pY})/(${pY}*0.5));
    float xOff=mod(row,2.0)<0.5?0.0:${pX}*0.5;
    foldedP.x = mod(x+xOff+${pX}*0.5,${pX})-${pX}*0.5;
    foldedP.y = mod(y+${pY}*0.5,${pY})-${pY}*0.5; }`;
    }
    return `
  { float x = foldedP.x - ${oX}; float y = foldedP.y - ${oY};
    foldedP.x = mod(x+${pX}*0.5,${pX})-${pX}*0.5;
    foldedP.y = mod(y+${pY}*0.5,${pY})-${pY}*0.5; }`;
  }

  /**
   * Universally apply a node's own transform (posX/Y/Z, pivotX/Y/Z,
   * rotateX/Y/Z, scale) as a GLSL wrapper around its raw generated function.
   *
   * The raw function keeps its original name internally (renamed to
   * `<fn>_raw`); a new function under the ORIGINAL name (`<fn>`) is emitted
   * that applies the inverse transform to the query point, calls `_raw`,
   * and multiplies the result by scale. Every other node's generated code
   * calls inputs by their original unwrapped name, so this rename-and-wrap
   * is completely transparent to every call site in the graph — a node
   * either has a transform or it doesn't, and callers never need to know
   * which.
   *
   * Mirrors NodeEvaluator._applyNodeTransform exactly, just emitted as GLSL
   * text instead of a JS closure.
   */
  _wrapWithNodeTransform(node, glsl) {
    const t = node.transform;
    const identity = isIdentityTransform(t);
    // Universal mapper port — resolved here so it applies uniformly to
    // every node type that reaches this wrapper.
    const mapperInfo = this._resolveMapperInfo(node, 'mapper');
    const mapFn = mapperInfo?.fnName || null;

    // Universal painted-region gate for that mapper — mirrors
    // NodeEvaluator._applyNodeTransform's identical change exactly. A
    // node's OWN mask (painted directly on its own card) confines the
    // mapper's visible effect to the painted area.
    const maskFnName = mapFn ? this._maskFieldGLSL(node) : null;

    if (identity && !mapFn) return glsl;

    const fn      = this._fnName(node.id);
    const rawName = `${fn}_raw`;
    const wrapped = glsl.replace(new RegExp(`${fn}\\(`, 'g'), `${rawName}(`);

    const is3D = this._nodeOutputIs3D(node);

    const tx  = this._f(t.posX    ?? 0);
    const ty  = this._f(t.posY    ?? 0);
    const tz  = this._f(t.posZ    ?? 0);
    const pvx = this._f(t.pivotX  ?? 0);
    const pvy = this._f(t.pivotY  ?? 0);
    const pvz = this._f(t.pivotZ  ?? 0);
    const rx  = this._f(t.rotateX ?? 0);
    const ry  = this._f(t.rotateY ?? 0);
    const rz  = this._f(t.rotateZ ?? 0);
    const rawScale   = t.scale ?? 1;
    const safeScale  = Math.abs(rawScale) > 1e-6 ? rawScale : 1e-6;
    const sc  = this._f(safeScale);

    // Mapper applied to the LOCAL, PRE-SCALE distance value — matches
    // NodeEvaluator._applyNodeTransform's ordering exactly. When an
    // honest Lipschitz bound L is available, divide by it here so the
    // resulting value is safe for sphere tracing (see
    // _computeMapperLipschitz's doc comment for which mappers qualify).
    let mapLine = '';
    // Masked mapper reads the mask in the SAME local-space point `q` the
    // wrapper templates below already compute — for a 3D node q is vec3
    // and needs no adjustment; for a 2D node q is vec2, and the mask
    // function (always vec3-in, see _maskFieldGLSL) needs it lifted to
    // vec3(q, 0.0). is3D is computed just below this block in the
    // original source — see the full method for its declaration.
    const maskArg = is3D ? 'q' : 'vec3(q, 0.0)';
    if (mapFn && mapperInfo.lipschitz !== null) {
      const Lval = this._f(Math.max(mapperInfo.lipschitz, 1e-6));
      mapLine = maskFnName
        ? `{ float dMapped = ${mapFn}(d) / ${Lval}; float mw = ${maskFnName}(${maskArg}); d = mix(d, dMapped, mw); }`
        : `d = ${mapFn}(d); d = d / ${Lval};`;
    } else if (mapFn) {
      // No rigorous bound available for this mapper type (exponential/
      // logarithmic/power) — applied as-is. SceneManager's quality
      // heuristic still forces very conservative step sizes for these
      // three, which mitigates but does not mathematically guarantee
      // correctness.
      mapLine = maskFnName
        ? `{ float dMapped = ${mapFn}(d); float mw = ${maskFnName}(${maskArg}); d = mix(d, dMapped, mw); }`
        : `d = ${mapFn}(d);`;
    }

    let wrapperFn;
    if (is3D) {
      wrapperFn = `
// transform + mapper wrapper for node ${node.id}
float ${fn}(vec3 p) {
  vec3 q = p - vec3(${tx}, ${ty}, ${tz}) - vec3(${pvx}, ${pvy}, ${pvz});

  { float cz = cos(-${rz}); float sz = sin(-${rz});
    q = vec3(q.x*cz - q.y*sz, q.x*sz + q.y*cz, q.z); }
  { float cy = cos(-${ry}); float sy = sin(-${ry});
    q = vec3(q.x*cy + q.z*sy, q.y, -q.x*sy + q.z*cy); }
  { float cx = cos(-${rx}); float sx = sin(-${rx});
    q = vec3(q.x, q.y*cx - q.z*sx, q.y*sx + q.z*cx); }

  q = q / ${sc} + vec3(${pvx}, ${pvy}, ${pvz});
  float d = ${rawName}(q);
  ${mapLine}
  return d * ${sc};
}`;
    } else {
      wrapperFn = `
// transform + mapper wrapper for node ${node.id}
float ${fn}(vec2 p) {
  vec2 q = p - vec2(${tx}, ${ty}) - vec2(${pvx}, ${pvy});
  { float c = cos(-${rz}); float s = sin(-${rz});
    q = vec2(q.x*c - q.y*s, q.x*s + q.y*c); }
  q = q / ${sc} + vec2(${pvx}, ${pvy});
  float d = ${rawName}(q);
  ${mapLine}
  return d * ${sc};
}`;
    }

    return wrapped + '\n' + wrapperFn;
  }

  // ── 3D node templates ─────────────────────────────────────────────────────

  _generate3DNode(node) {
    const fn = this._fnName(node.id);
    const p  = node.params;

    switch (node.type) {

      case 'sphere': {
        const r  = this._f(p.radius ?? 1);
        return `// sphere node ${node.id}
float ${fn}(vec3 p) {
  return length(p) - ${r};
}`;
      }

      case 'box': {
        const bx = this._f((p.width  ?? 2) / 2);
        const by = this._f((p.height ?? 2) / 2);
        const bz = this._f((p.depth  ?? 2) / 2);
        const cr = this._f(p.cornerRounding ?? 0);
        return `// box node ${node.id}
float ${fn}(vec3 p) {
  vec3 q = abs(p) - vec3(${bx}, ${by}, ${bz});
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - ${cr};
}`;
      }

      case 'cylinder': {
        const r      = this._f(p.radius ?? 1);
        const h      = this._f((p.height ?? 2) / 2);
        const capped = p.capped !== 'no';
        const cr     = this._f(p.cornerRounding ?? 0);
        // Always Y-axis, origin-centered. Orientation is now handled
        // entirely by the node's own transform.rotateX/Y/Z.
        if (!capped) {
          return `// cylinder (infinite) node ${node.id}
float ${fn}(vec3 p) {
  return length(vec2(p.x, p.z)) - ${r} - ${cr};
}`;
        }
        return `// cylinder (capped) node ${node.id}
float ${fn}(vec3 p) {
  vec2 d = vec2(length(vec2(p.x, p.z)) - ${r}, abs(p.y) - ${h});
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0)) - ${cr};
}`;
      }

      case 'capsule': {
  const r    = this._f(p.radius ?? 0.5);
  const half = this._f((p.height ?? 2) / 2);

  return `// capsule node ${node.id}
  float ${fn}(vec3 p) {
    vec3 a  = vec3(0.0, -${half}, 0.0);
    vec3 b  = vec3(0.0,  ${half}, 0.0);
    vec3 pa = p - a;
    vec3 ba = b - a;
    float denom = max(dot(ba, ba), 1e-10);
    float t = clamp(dot(pa, ba) / denom, 0.0, 1.0);
    return length(pa - ba * t) - ${r};
  }`;
    }

      case 'torus': {
        const R  = this._f(p.majorRadius ?? 2);
        const r  = this._f(p.minorRadius ?? 0.5);
        return `// torus node ${node.id}
float ${fn}(vec3 p) {
  vec2 t  = vec2(length(vec2(p.x, p.z)) - ${R}, p.y);
  return length(t) - ${r};
}`;
      }

      case 'cone': {
        const r    = this._f(p.radius ?? 1);
        const h    = this._f(p.height ?? 2);

        return `// cone node ${node.id}
float ${fn}(vec3 p) {
  vec3  q    = p;
  float rba  = -${r};
  float baba = ${h} * ${h};
  float paba = q.y / ${h};
  float x    = length(vec2(q.x, q.z));
  float cax  = max(0.0, x - ${r} * (1.0 - clamp(paba, 0.0, 1.0)));
  float cay  = abs(paba - 0.5) - 0.5;
  float k    = rba*rba + baba;
  float f    = clamp((rba*(x-${r}) + paba*baba)/k, 0.0, 1.0);
  float cbx  = x - ${r} - f*rba;
  float cby  = paba - f;
  float s    = (cbx < 0.0 && cay < 0.0) ? -1.0 : 1.0;
  return s * sqrt(min(cax*cax + cay*cay*baba,
                      cbx*cbx + cby*cby*baba));
}`;
      }

      case 'plane': {
        const nx  = this._f(p.nx     ?? 0);
        const ny  = this._f(p.ny     ?? 1);
        const nz  = this._f(p.nz     ?? 0);
        const off = this._f(p.offset ?? 0);
        return `// plane node ${node.id}
float ${fn}(vec3 p) {
  return dot(p, normalize(vec3(${nx}, ${ny}, ${nz}))) - ${off};
}`;
      }

      case 'importedGeometry': {
        const asset = getImportedAsset(node.params.assetId);
        if (!asset) return this._fallback3D(fn, node.id, 'importedGeometry: asset not loaded');
        const vol = getImportedAssetVolume(node.params.assetId);
        if (vol) {
          const volFn = this._declareVolumeGLSL(asset.id, vol);
          return `// importedGeometry node ${node.id}: lookup in the baked distance volume (${vol.nx}x${vol.ny}x${vol.nz}, cell ${vol.cell})
float ${fn}(vec3 p) {
  return ${volFn}(p) - ${this._f(0.6 * vol.cell)};   // preview only: a skin 0.6 lattice cells thicker, so a wall thinner than one cell never falls between lattice points (export, picking and the flat view use the exact mesh)
}`;
        }
        // No volume yet: start (or continue) the bake in the background and draw the mesh's bounding box until it is
        // ready. The scene regenerates its shader by itself when the bake ends.
        requestAssetVolume(asset.id);
        const b = asset.geometry.bounds;
        const c = [0, 1, 2].map(k => (b.min[k] + b.max[k]) / 2);
        const h = [0, 1, 2].map(k => b.size[k] / 2);
        this._importedWarned = this._importedWarned || new Set();
        if (!this._importedWarned.has(node.id)) {
          this._importedWarned.add(node.id);
          console.info(`importedGeometry node ${node.id}: the distance volume for the Ray March view is being baked in the background; ` +
            `until it is ready the bounding box is drawn (CPU render modes, picking and STL export already use the real mesh).`);
        }
        return `// importedGeometry node ${node.id} — PLACEHOLDER (bounding box) until the distance volume is baked
float ${fn}(vec3 p) {
  vec3 q = abs(p - vec3(${this._f(c[0])}, ${this._f(c[1])}, ${this._f(c[2])})) - vec3(${this._f(h[0])}, ${this._f(h[1])}, ${this._f(h[2])});
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}`;
      }

      default:
        return this._fallback3D(fn, node.id, `unknown 3D type: ${node.type}`);
    }
  }

  // ── Bridge node templates (2D input → 3D output) ──────────────────────────

  _generateBridgeNode(node) {
    const fn = this._fnName(node.id);
    const p  = node.params;

    switch (node.type) {

      case 'extrudeNode': {
        const inputFn  = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback3D(fn, node.id, 'extrudeNode missing sdf');

        // Check if input is 3D — extruding a 3D solid would be 4D (v2+)
        const edge     = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode = edge ? this.graph.nodes.get(edge.fromNode) : null;
        if (baseNode && this._nodeOutputIs3D(baseNode)) {
          console.warn(
            `ExtrudeNode ${node.id}: input is a 3D solid (${baseNode.type}). ` +
            `Extruding a 3D solid into a 4th dimension is not supported in isoline v1. ` +
            `Connect a 2D primitive (circle, polygon, arc) to Extrude instead. ` +
            `4D operations are planned for isoline v2.`
          );
          return this._fallback3D(fn, node.id,
            `extrudeNode: 3D→4D not supported in v1. Connect a 2D shape.`
          );
        }

        const h = this._f((p.height ?? 1) / 2);
        return `// extrudeNode ${node.id}  (height=${this._f(p.height ?? 1)})
float ${fn}(vec3 p) {
  float d2 = ${inputFn}(p.xy);
  float dz = abs(p.z) - ${h};
  return min(max(d2, dz), 0.0) + length(max(vec2(d2, dz), 0.0));
}`;
      }

      case 'revolveNode': {
        const inputFn  = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback3D(fn, node.id, 'revolveNode missing sdf');

        const edge     = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode = edge ? this.graph.nodes.get(edge.fromNode) : null;
        if (baseNode && this._nodeOutputIs3D(baseNode)) {
          console.warn(
            `RevolveNode ${node.id}: input is a 3D solid (${baseNode.type}). ` +
            `Revolving a 3D solid is not supported in isoline v1. ` +
            `Connect a 2D primitive (circle, polygon, line) to Revolve instead. ` +
            `Advanced revolution operations are planned for isoline v2.`
          );
          return this._fallback3D(fn, node.id,
            `revolveNode: 3D input not supported in v1. Connect a 2D shape.`
          );
        }

        const off  = this._f(p.offset ?? 0);
        const axis = p.axis ?? 'Y';

        // For each axis, compute the radial distance from that axis (q)
        // and the axial coordinate (h), then evaluate the 2D profile SDF
        // at (q, h). This is the standard surface-of-revolution formula
        // applied to whichever world axis the user selected.
        // Y (default): revolves around the vertical axis — profile in XY
        //              plane, sweeping around Y, same as a standard lathe.
        // X: revolves around the horizontal axis — useful for shapes that
        //    are naturally described in side view (a dome, an arch profile).
        // Z: revolves around the depth axis — useful for front-facing profiles.
        if (axis === 'X') {
          return `// revolveNode (axis=X) ${node.id}
float ${fn}(vec3 p) {
  float q = length(vec2(p.y, p.z)) - ${off};
  return ${inputFn}(vec2(q, p.x));
}`;
        } else if (axis === 'Z') {
          return `// revolveNode (axis=Z) ${node.id}
float ${fn}(vec3 p) {
  float q = length(vec2(p.x, p.y)) - ${off};
  return ${inputFn}(vec2(q, p.z));
}`;
        } else {
          return `// revolveNode (axis=Y) ${node.id}
float ${fn}(vec3 p) {
  float q = length(vec2(p.x, p.z)) - ${off};
  return ${inputFn}(vec2(q, p.y));
}`;
        }
      }

      default:
        return this._fallback3D(fn, node.id, `unknown bridge type: ${node.type}`);
    }
  }

  // ── 2D node templates ─────────────────────────────────────────────────────

  _generate2DNode(node, mode) {
    // NOTE: the `mode` parameter ('2d'|'3d') is not used for source geometry
    // nodes (circle, polygon, arc etc) because they are always 2D by definition.
    // For transform nodes, dimension is determined by _nodeOutputIs3D() which
    // walks the graph to detect whether the input chain is 3D.
    // The `mode` parameter is retained for future use (e.g. generating
    // dimension-specific variants of mapper nodes in a later version).
    const fn = this._fnName(node.id);
    const p  = node.params;

    switch (node.type) {

      // ── Region primitives (exact SDF, negative inside) ──────────────────

      case 'circle': {
        const r  = this._f(p.radius ?? 1);
        return `// circle node ${node.id}
float ${fn}(vec2 p) {
  return length(p) - ${r};
}`;
      }

      case 'regularPolygon': {
        const N    = Math.max(3, Math.round(p.sides ?? 6));
        const size = this._f(p.size     ?? 1);
        // The + π/2 offset is baked in purely so the polygon's flat top
        // faces up by default — a fixed visual convention, not user rotation
        // (use transform.rotateZ for that).
        const rot  = this._f(Math.PI / 2);
        const apo  = this._f(Math.cos(Math.PI / N));
        const sec  = this._f((Math.PI * 2) / N);
        return `// regularPolygon node ${node.id}  (${N} sides)
float ${fn}(vec2 p) {
  vec2 q = p;
  // NOTE: rotating by +rot here (NOT cos(-rot)/sin(-rot) as this
  // previously read) — the negated version rotated the opposite direction
  // from the CPU NodeEvaluator implementation, causing GLSL (Ray March)
  // and CPU (Marching Squares) rendering of the same node to disagree by
  // 180°. Fixed to match CPU exactly.
  float c = cos(${rot}); float s = sin(${rot});
  q = vec2(q.x*c - q.y*s, q.x*s + q.y*c);
  float sector = ${sec};
  float a = atan(q.y, q.x);
  a = a - sector * floor(a / sector + 0.5);
  float r = length(q);
  return r * cos(a) - ${size} * ${apo};
}`;
      }

      case 'polytope': {
        let verts;
        try {
          verts = typeof p.vertices === 'string' ? JSON.parse(p.vertices) : p.vertices;
          if (!Array.isArray(verts) || verts.length < 3) throw new Error();
        } catch(_) {
          verts = [[-1,-1],[1,-1],[1,1],[-1,1]];
        }
        const N   = verts.length;
        const vertLines = verts.map(([x,y],i) =>
          `  vec2 v${i} = vec2(${this._f(x)}, ${this._f(y)});`
        ).join('\n');
        const edgeLines = Array.from({length:N},(_,i) => {
          const j = (i+1)%N;
          return `  { vec2 e=v${j}-v${i}; vec2 n=vec2(e.y,-e.x);` +
                 ` maxD=max(maxD, dot(lp-v${i},normalize(n))); }`;
        }).join('\n');
        return `// polytope node ${node.id}  (${N} verts)
float ${fn}(vec2 p) {
  vec2 lp=p;
${vertLines}
  float maxD=-1e10;
${edgeLines}
  return maxD;
}`;
      }

      // ── Curve primitives (SDF >= 0, needs isoOffset) ─────────────────────

      case 'triangle': {
        const sz  = this._f(p.size           ?? 1);
        const h   = this._f((p.size ?? 1) * Math.sqrt(3) / 2);
        const cr  = this._f(p.cornerRounding ?? 0);
        return `// triangle node ${node.id}
float ${fn}(vec2 p) {
  vec2 q=p;
  float h=${h};
  vec2 v0=vec2(0.0, h*0.6667);
  vec2 v1=vec2(-${sz}*0.5,-h*0.3333);
  vec2 v2=vec2( ${sz}*0.5,-h*0.3333);
  vec2 e0=v1-v0; vec2 e1=v2-v1; vec2 e2=v0-v2;
  float d0=length(q-v0-e0*clamp(dot(q-v0,e0)/dot(e0,e0),0.0,1.0));
  float d1=length(q-v1-e1*clamp(dot(q-v1,e1)/dot(e1,e1),0.0,1.0));
  float d2=length(q-v2-e2*clamp(dot(q-v2,e2)/dot(e2,e2),0.0,1.0));
  return min(d0,min(d1,d2)) - ${cr};
}`;
      }

      case 'arc': {
        const r  = this._f(p.radius     ?? 1);
        const sa = this._f(p.startAngle ?? 0);
        const ea = this._f(p.endAngle   ?? Math.PI);
        return `// arc node ${node.id}
float ${fn}(vec2 p) {
  vec2 q=p;
  float phi=atan(q.y,q.x);
  float sweep=${ea}-${sa};
  float phiN=mod(phi-${sa},6.2831853);
  if(phiN<=sweep){ return abs(length(q)-${r}); }
  vec2 ps=vec2(${r}*cos(${sa}),${r}*sin(${sa}));
  vec2 pe=vec2(${r}*cos(${ea}),${r}*sin(${ea}));
  return min(length(q-ps),length(q-pe));
}`;
      }

      case 'lineSegment': {
        const x1 = this._f(p.x1 ?? 0);
        const y1 = this._f(p.y1 ?? 0);
        const x2 = this._f(p.x2 ?? 1);
        const y2 = this._f(p.y2 ?? 0);
        return `// lineSegment node ${node.id}
float ${fn}(vec2 p) {
  vec2 a=vec2(${x1},${y1}); vec2 b=vec2(${x2},${y2});
  vec2 pa=p-a; vec2 ba=b-a;
  float t=clamp(dot(pa,ba)/dot(ba,ba),0.0,1.0);
  return length(pa-ba*t);
}`;
      }

      // ── Blend nodes ───────────────────────────────────────────────────────

      case 'rUnion':
      case 'rIntersection':
      case 'rDifference':
      case 'rBlend':
        return this._generateBinaryBlendNode(node);

      case 'morphBlend': {
        const fnA = this._resolveInputFn(node, 'sdfA');
        const fnB = this._resolveInputFn(node, 'sdfB');
        if (!fnA || !fnB) {
          return this._fallbackAdaptive(fn, node.id, 'morphBlend missing inputs', this._nodeOutputIs3D(node));
        }

        const edgeA = this.graph.getIncomingEdge(node.id, 'sdfA');
        const edgeB = this.graph.getIncomingEdge(node.id, 'sdfB');
        const nodeA = edgeA ? this.graph.nodes.get(edgeA.fromNode) : null;
        const nodeB = edgeB ? this.graph.nodes.get(edgeB.fromNode) : null;
        const aIs3D = nodeA && this._nodeOutputIs3D(nodeA);
        const bIs3D = nodeB && this._nodeOutputIs3D(nodeB);
        const dim   = (aIs3D || bIs3D) ? 'vec3' : 'vec2';

        const animated = (p.animated ?? 'no') === 'yes';
        const speed = this._f(p.speed ?? 0.8);
        const morphPhaseOffset = this._f(p.morphPhaseOffset ?? 0);
        // Matches the CPU formula exactly: (sin(time*speed + phaseOffset)+1)/2
        // stays in [0,1]. See NodeEvaluator.js's identical comment for what
        // morphPhaseOffset is for (Explore-after-Freeze continuity).
        const tExpr = animated ? `((sin(uTime * ${speed} + ${morphPhaseOffset}) + 1.0) * 0.5)` : this._f(p.t ?? 0.5);
        const callA = dim === 'vec3' ? (aIs3D ? 'p' : 'p.xy') : 'p';
        const callB = dim === 'vec3' ? (bIs3D ? 'p' : 'p.xy') : 'p';

        // Painted-region gate — mirrors rUnion/rIntersection/rDifference/
        // rBlend's identical maskFrom treatment above.
        const maskFrom = p.maskFrom ?? 'none';
        const gateHostNode = maskFrom === 'sdfB' ? nodeB : maskFrom === 'sdfA' ? nodeA : null;
        const maskFnName = gateHostNode ? this._maskFieldGLSLParent(gateHostNode) : null;
        const maskQueryArg = dim === 'vec3' ? 'p' : 'vec3(p, 0.0)';

        return `// morphBlend node ${node.id}
float ${fn}(${dim} p) {
  float t = ${tExpr};
  float dA = ${fnA}(${callA});
  float dB = ${fnB}(${callB});
  float morphed = mix(dA, dB, t);
${maskFnName ? `  float mw = ${maskFnName}(${maskQueryArg});
  float base = ${maskFrom === 'sdfB' ? 'dB' : 'dA'};
  return base + (morphed - base) * mw;` : '  return morphed;'}
}`;
      }

      case 'schurBlend': {
        const fnA = this._resolveInputFn(node, 'sdfA');
        const fnB = this._resolveInputFn(node, 'sdfB');
        if (!fnA || !fnB) {
          return this._fallbackAdaptive(fn, node.id, 'schurBlend missing inputs', this._nodeOutputIs3D(node));
        }

        const op  = p.operation  ?? 'union';
        const sm  = this._f(p.smoothness ?? 8);
        const iso = this._f(p.isoOffset  ?? 0.15);

        // No affine transform here anymore — placing/rotating/scaling the
        // blended result is now the job of this node's own universal
        // transform (applied by _wrapWithNodeTransform AFTER this raw
        // generator runs). Mathematically equivalent to the old approach.

        const REGION = new Set(['circle','regularPolygon','polytope',
                                'sphere','box','cylinder','capsule','torus','cone','plane']);
        const edgeA  = this.graph.getIncomingEdge(node.id, 'sdfA');
        const edgeB  = this.graph.getIncomingEdge(node.id, 'sdfB');
        const nodeA  = edgeA ? this.graph.nodes.get(edgeA.fromNode) : null;
        const nodeB  = edgeB ? this.graph.nodes.get(edgeB.fromNode) : null;
        const offA   = (nodeA && REGION.has(nodeA.type)) ? '0.0' : iso;
        const offB   = (nodeB && REGION.has(nodeB.type)) ? '0.0' : iso;

        const blendCall =
          op === 'intersection' ? `rIntersection(dA,dB,${sm})` :
          op === 'difference'   ? `rDifference(dA,dB,${sm})`   :
                                  `rUnion(dA,dB,${sm})`;
        const aIs3D = nodeA && this._nodeOutputIs3D(nodeA);
        const bIs3D = nodeB && this._nodeOutputIs3D(nodeB);
        const dim   = (aIs3D || bIs3D) ? 'vec3' : 'vec2';
        const bothRegion = (nodeA && REGION.has(nodeA.type)) &&
                           (nodeB && REGION.has(nodeB.type));
        const outputOff  = bothRegion ? iso : '0.0';
        return `// schurBlend node ${node.id}  (${op})
float ${fn}(${dim} p) {
  float dA=${fnA}(${aIs3D ? 'p' : dim==='vec3'?'p.xy':'p'})-${offA};
  float dB=${fnB}(${bIs3D ? 'p' : dim==='vec3'?'p.xy':'p'})-${offB};
  return ${blendCall} - ${outputOff};
}`;
      }

      // ── Transform nodes ───────────────────────────────────────────────────

      case 'tilingNode': {
        const inputFn = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback2D(fn, node.id, 'tilingNode missing sdf');

        const lattice = p.lattice    ?? 'square';
        const pX      = this._f(p.periodX   ?? 3);
        const pY      = this._f(p.periodY   ?? 3);
        const pZ      = this._f(p.periodZ   ?? 3);
        const oX      = this._f(p.offsetX   ?? 0);
        const oY      = this._f(p.offsetY   ?? 0);
        const iso     = this._f(p.isoOffset ?? 0);
        // extent/count params: this whole block previously did NOT exist
        // in this file — the Tiling/Repeat merge landed in NodeSpec.js and
        // NodeEvaluator.js but was never applied here, so GLSL tilingNode
        // had no finite-extent capability at all until now.
        const finite  = (p.extent ?? 'infinite') === 'finite';
        const hx      = this._f(Math.floor(Math.round(p.countX ?? 3) / 2));
        const hy      = this._f(Math.floor(Math.round(p.countY ?? 3) / 2));
        const hz      = this._f(Math.floor(Math.round(p.countZ ?? 1) / 2));

        const edge     = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const CURVE    = new Set(['lineSegment','triangle','arc']);
        const isCurve  = baseNode && CURVE.has(baseNode.type);
        const isoLine  = `  d = d - ${iso};`;

        const is3D = baseNode && this._nodeOutputIs3D(baseNode);
        const dim  = is3D ? 'vec3' : 'vec2';

        let foldBody;
        if (finite) {
          // Finite: clamp-round (parity with the old standalone repeatNode's
          // square grid). Hex/triangular/brick clamp their integer lattice
          // indices the same way — an approximation for those three (see
          // NodeEvaluator.js's matching CPU comment), not a perfectly
          // hex/brick-shaped bounded region.
          if (lattice === 'hexagonal' || lattice === 'triangular') {
            const div = lattice === 'triangular' ? '1.7320508' : '1.0';
            foldBody = `
  float p2=${pX}/${div};
  float a1x=p2; float a1y=0.0;
  float a2x=p2*0.5; float a2y=p2*0.8660254;
  float det=a1x*a2y-a1y*a2x;
  float u=(a2y*x-a2x*y)/det; float v=(-a1y*x+a1x*y)/det;
  float ru=clamp(floor(u+0.5),-${hx},${hx});
  float rv=clamp(floor(v+0.5),-${hy},${hy});
  x=x-(ru*a1x+rv*a2x);
  y=y-(ru*a1y+rv*a2y);`;
          } else if (lattice === 'brick') {
            foldBody = `
  float rowIdx=clamp(floor(y/${pY}+0.5),-${hy},${hy});
  float xOff=(mod(rowIdx,2.0)==0.0)?0.0:${pX}*0.5;
  float ix=clamp(floor((x+xOff)/${pX}+0.5),-${hx},${hx});
  x=x-ix*${pX}-xOff;
  y=y-rowIdx*${pY};`;
          } else {
            foldBody = `
  float ix=clamp(floor(x/${pX}+0.5),-${hx},${hx});
  float iy=clamp(floor(y/${pY}+0.5),-${hy},${hy});
  x=x-ix*${pX};
  y=y-iy*${pY};`;
          }
        } else if (lattice === 'hexagonal') {
          foldBody = `
  float a1x=${pX}; float a1y=0.0;
  float a2x=${pX}*0.5; float a2y=${pX}*0.8660254;
  float det=a1x*a2y-a1y*a2x;
  float u=(a2y*x-a2x*y)/det; float v=(-a1y*x+a1x*y)/det;
  x=x-(floor(u+0.5)*a1x+floor(v+0.5)*a2x);
  y=y-(floor(u+0.5)*a1y+floor(v+0.5)*a2y);`;
        } else if (lattice === 'triangular') {
          foldBody = `
  float p2=${pX}/1.7320508;
  float a1x=p2; float a1y=0.0;
  float a2x=p2*0.5; float a2y=p2*0.8660254;
  float det=a1x*a2y-a1y*a2x;
  float u=(a2y*x-a2x*y)/det; float v=(-a1y*x+a1x*y)/det;
  x=x-(floor(u+0.5)*a1x+floor(v+0.5)*a2x);
  y=y-(floor(u+0.5)*a1y+floor(v+0.5)*a2y);`;
        } else if (lattice === 'brick') {
          foldBody = `
  float row=floor(mod(y+${pY}*0.5,${pY})/(${pY}*0.5));
  float xOff=mod(row,2.0)<0.5?0.0:${pX}*0.5;
  x=mod(x+xOff+${pX}*0.5,${pX})-${pX}*0.5;
  y=mod(y+${pY}*0.5,${pY})-${pY}*0.5;`;
        } else {
          foldBody = `
  x=mod(x+${pX}*0.5,${pX})-${pX}*0.5;
  y=mod(y+${pY}*0.5,${pY})-${pY}*0.5;`;
        }

        // Z — only touched when finite; infinite leaves Z completely
        // unchanged for full backward compatibility with every pre-merge
        // scene (matches NodeEvaluator.js's CPU case exactly).
        const zExpr = finite
          ? `p.z - clamp(floor(p.z/${pZ}+0.5),-${hz},${hz})*${pZ}`
          : `p.z`;

        const callExpr = is3D
          ? `${inputFn}(vec3(x+${oX},y+${oY},${zExpr}))`
          : `${inputFn}(vec2(x+${oX},y+${oY}))`;

        return `// tilingNode ${node.id}  (${lattice}, extent=${finite ? 'finite' : 'infinite'})
float ${fn}(${dim} p) {
  float x=p.x-${oX}; float y=p.y-${oY};
${foldBody}
  float d=${callExpr};
${isoLine}
  return d;
}`;
      }

      case 'symmetryFoldNode': {
        const inputFn = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback2D(fn, node.id, 'symmetryFoldNode missing sdf');

        const folds  = Math.max(1, Math.round(p.folds ?? 6));
        const cx     = this._f(p.foldCenterX  ?? 0);
        const cy     = this._f(p.foldCenterY  ?? 0);
        const rot    = this._f(p.rotation ?? 0);
        const refX   = p.reflectX === 'yes';
        const refY   = p.reflectY === 'yes';
        const sector = this._f((Math.PI * 2) / folds);

        // Detect if input is 3D — fold only XY, preserve Z
        const edge     = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const is3D     = baseNode && this._nodeOutputIs3D(baseNode);
        const dim      = is3D ? 'vec3' : 'vec2';

        const rotBlock = (p.rotation ?? 0) !== 0 ? `
  float cR=cos(-${rot}); float sR=sin(-${rot});
  float xr=x*cR-y*sR; float yr=x*sR+y*cR; x=xr; y=yr;` : '';

        const callExpr = is3D
          ? `${inputFn}(vec3(x+${cx},y+${cy},p.z))`
          : `${inputFn}(vec2(x+${cx},y+${cy}))`;

        return `// symmetryFoldNode ${node.id}  (${folds}-fold)
float ${fn}(${dim} p) {
  float x=p.x-${cx}; float y=p.y-${cy};
${rotBlock}
  float sector=${sector};
  float a=atan(y,x);
  a=a-sector*floor(a/sector+0.5);
  float r=length(vec2(x,y));
  x=r*cos(a); y=r*sin(a);
  ${refX?'x=abs(x);':''} ${refY?'y=abs(y);':''}
  return ${callExpr};
}`;
      }

      case 'symmetryOrbitNode': {
        const inputFn  = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback2D(fn, node.id, 'symmetryOrbitNode missing sdf');

        const folds    = Math.max(1, Math.round(p.folds ?? 6));
        const cx       = this._f(p.orbitCenterX   ?? 0);
        const cy       = this._f(p.orbitCenterY   ?? 0);
        const rot      = this._f(p.rotation  ?? 0);
        const refX     = p.reflectX === 'yes';
        const combiner = p.combiner ?? 'min';
        const sm       = this._f(p.smoothness ?? 8);
        const sector   = this._f((Math.PI * 2) / folds);

        // Detect 3D input — orbit folds XY only, preserves Z
        const edge     = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const is3D     = baseNode && this._nodeOutputIs3D(baseNode);
        const dim      = is3D ? 'vec3' : 'vec2';

        const combineExpr =
          combiner === 'max'       ? 'max(d,di)'           :
          combiner === 'smoothMin' ? `rUnion(d,di,${sm})`  :
                                     'min(d,di)';

        // Build the inner call expression depending on dimension
        const makeCall = (tpExpr) => is3D
          ? `${inputFn}(vec3(${tpExpr},p.z))`
          : `${inputFn}(vec2(${tpExpr}))`;

        const fwdCall = makeCall(`dx*c-dy*s+${cx},dx*s+dy*c+${cy}`);
        const reflCall = refX
          ? makeCall(`-(dx*c-dy*s)+${cx},(dx*s+dy*c)+${cy}`)
          : null;

        const reflBlock = refX ? `
  for(int k=0;k<${folds};k++){
    float theta=${rot}+float(k)*sector;
    float c=cos(-theta); float s=sin(-theta);
    float dx=p.x-${cx}; float dy=p.y-${cy};
    float di=${reflCall}; d=${combineExpr};
  }` : '';

        return `// symmetryOrbitNode ${node.id}  (${folds}-fold)
float ${fn}(${dim} p) {
  float d=1e10; float sector=${sector};
  for(int k=0;k<${folds};k++){
    float theta=${rot}+float(k)*sector;
    float c=cos(-theta); float s=sin(-theta);
    float dx=p.x-${cx}; float dy=p.y-${cy};
    float di=${fwdCall}; d=${combineExpr};
  }
${reflBlock}
  return d;
}`;
      }

      case 'mobiusNode': {
        const inputFn = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback2D(fn, node.id, 'mobiusNode missing sdf');

        // Wrap each coefficient in parentheses so that negative values
        // like -1.87 produce (1.0)*x+(-1.87)*y rather than 1.0*x--1.87*y.
        // The double-minus (--) is a GLSL parse error on some drivers even
        // though it is mathematically identical to subtraction.
        const aRe = `(${this._f(p.aRe ?? 1)})`;
        const aIm = `(${this._f(p.aIm ?? 0)})`;
        const bRe = `(${this._f(p.bRe ?? 0)})`;
        const bIm = `(${this._f(p.bIm ?? 0)})`;
        const cRe = `(${this._f(p.cRe ?? 0)})`;
        const cIm = `(${this._f(p.cIm ?? 0)})`;
        const dRe = `(${this._f(p.dRe ?? 1)})`;
        const dIm = `(${this._f(p.dIm ?? 0)})`;

        // Detect 3D input — Möbius operates on XY complex plane, preserves Z
        const edge     = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const is3D     = baseNode && this._nodeOutputIs3D(baseNode);
        const dim      = is3D ? 'vec3' : 'vec2';
        const callExpr = is3D
          ? `${inputFn}(vec3(tx,ty,p.z))`
          : `${inputFn}(vec2(tx,ty))`;

        // Use only addition throughout — all signs are carried by the
        // parenthesised coefficient literals, so no -- can ever appear.
        return `// mobiusNode ${node.id}
float ${fn}(${dim} p) {
  float x = p.x; float y = p.y;
  float nRe  = ${aRe}*x + (${this._f(-(p.aIm ?? 0))})*y + ${bRe};
  float nIm  = ${aRe}*y + ${aIm}*x + ${bIm};
  float dnRe = ${cRe}*x + (${this._f(-(p.cIm ?? 0))})*y + ${dRe};
  float dnIm = ${cRe}*y + ${cIm}*x + ${dIm};
  float denom = dnRe*dnRe + dnIm*dnIm;
  if (denom < 1e-10) return 1e10;
  float tx = (nRe*dnRe + nIm*dnIm) / denom;
  float ty = (nIm*dnRe - nRe*dnIm) / denom;
  return ${callExpr};
}`;
      }

      case 'noiseDisplaceNode': {
        const inputFn  = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallbackAdaptive(fn, node.id, 'noiseDisplace missing sdf', this._nodeOutputIs3D(node));

        // amplitude/frequency/speed are now UNIFORMS, not baked literals
        // — previously every slider tick changed the generated shader
        // SOURCE TEXT, correctly triggering a recompile (the diff check
        // itself was working as intended), but a recompile per drag
        // frame is exactly what made this node's sliders feel slow.
        const amp      = this._uniformFloat(node, 'ndAmplitude', node.params.amplitude ?? 0.3);
        const freq     = this._uniformFloat(node, 'ndFrequency', node.params.frequency ?? 3.0);
        const animated = (node.params.animated ?? 'no') === 'yes';
        const speedVal = this._uniformFloat(node, 'ndSpeed', node.params.speed ?? 0.4);
                const frozenOffsetVal = this._uniformFloat(node, 'ndFrozenOffset', node.params.frozenOffset ?? 0);
        const resumedAtVal = this._uniformFloat(node, 'ndResumedAt', node.params.resumedAtTime ?? 0);

        const edge     = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const is3D     = baseNode && this._nodeOutputIs3D(baseNode);
        const dim      = is3D ? 'vec3' : 'vec2';

        const useMaskFromInput = node.params.useMaskFromInput ?? 'no';
        const maskFnName = (useMaskFromInput === 'yes' && baseNode)
          ? this._maskFieldGLSLParent(baseNode)
          : null;

        // frozenOffsetVal is ALWAYS added; the animated term uses
        // (uTime - resumedAtVal), NOT raw uTime — mirrors NodeEvaluator.js's
        // CPU formula exactly (see that file's identical comment). Keeps
        // Freeze exact and Explore-again a true continuation, not a jump.
        const timeOffset = ` + ${frozenOffsetVal}` + (animated ? ` + (uTime - ${resumedAtVal}) * ${speedVal}` : '');

        if (is3D) {
          const sampleCoord =
            `vec3(p.x * ${freq}, p.y * ${freq}, p.z * ${freq}${timeOffset})`;
          return `// noiseDisplaceNode ${node.id}  (3D, animated=${animated})
float ${fn}(vec3 p) {
  float baseVal = ${inputFn}(p);
  float n = ndNoise3(${sampleCoord}) * 2.0 - 1.0;
  float displaced = baseVal + n * ${amp};
${maskFnName ? `  float mw = ${maskFnName}(p);
  return baseVal + (displaced - baseVal) * mw;` : '  return displaced;'}
}`;
        } else {
          const sampleCoord =
            `vec2(p.x * ${freq}, p.y * ${freq}${timeOffset})`;
          return `// noiseDisplaceNode ${node.id}  (2D, animated=${animated})
float ${fn}(vec2 p) {
  float baseVal = ${inputFn}(p);
  float n = ndNoise2(${sampleCoord}) * 2.0 - 1.0;
  float displaced = baseVal + n * ${amp};
${maskFnName ? `  float mw = ${maskFnName}(vec3(p, 0.0));
  return baseVal + (displaced - baseVal) * mw;` : '  return displaced;'}
}`;
        }
      }

      case 'twistNode': {
        const inputFn  = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback3D(fn, node.id, 'twistNode missing sdf');
        const strength = this._uniformFloat(node, 'twistStrength', node.params.strength ?? 1.0);

        // Detect input dimension. Twist is inherently 3D (rotates XZ by Y).
        // For 2D input, we lift to 3D (z=0) so the operation is still valid.
        const edge     = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const inputIs3D = baseNode && this._nodeOutputIs3D(baseNode);
        const inputCall = inputIs3D ? `${inputFn}(tp)` : `${inputFn}(tp.xy)`;

        return `// twistNode ${node.id}
float ${fn}(vec3 p) {
  float angle = p.y * ${strength};
  float c = cos(angle); float s = sin(angle);
  vec3 tp = vec3(c*p.x - s*p.z, p.y, s*p.x + c*p.z);
  return ${inputCall};
}`;
      }

      case 'bendNode': {
        const inputFn  = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback3D(fn, node.id, 'bendNode missing sdf');
        const strength = this._uniformFloat(node, 'bendStrength', node.params.strength ?? 0.5);

        const edge      = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode  = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const inputIs3D = baseNode && this._nodeOutputIs3D(baseNode);
        const inputCall = inputIs3D ? `${inputFn}(tp)` : `${inputFn}(tp.xy)`;

        return `// bendNode ${node.id}
float ${fn}(vec3 p) {
  float angle = p.x * ${strength};
  float c = cos(angle); float s = sin(angle);
  vec3 tp = vec3(c*p.x - s*p.y, s*p.x + c*p.y, p.z);
  return ${inputCall};
}`;
      }

      case 'transform3DNode': {
        const inputFn = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallback3D(fn, node.id, 'transform3DNode missing sdf');

        const tx = this._f(p.posX    ?? 0);
        const ty = this._f(p.posY    ?? 0);
        const tz = this._f(p.posZ    ?? 0);
        const rx = this._f(p.rotateX ?? 0);
        const ry = this._f(p.rotateY ?? 0);
        const rz = this._f(p.rotateZ ?? 0);

        const edge      = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode  = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const inputIs3D = baseNode && this._nodeOutputIs3D(baseNode);
        const inputCall = inputIs3D ? `${inputFn}(q)` : `${inputFn}(q.xy)`;

        // Inverse transform applied to the query point — identical math to
        // the CPU evaluator (transform3DNode case in NodeEvaluator.js) and
        // to the output-level placement wrapper generated below in
        // generate(). Applied in order: translate, inverse-Z, inverse-Y,
        // inverse-X. Each step reassigns q from a vec3 constructor, so all
        // components on the right-hand side are read BEFORE any are
        // overwritten — sequential rotation composition is correct.
        return `// transform3DNode ${node.id}
float ${fn}(vec3 p) {
  vec3 q = p - vec3(${tx}, ${ty}, ${tz});

  // Inverse Z rotation (undo roll)
  { float cz = cos(-${rz}); float sz = sin(-${rz});
    q = vec3(q.x*cz - q.y*sz, q.x*sz + q.y*cz, q.z); }

  // Inverse Y rotation (undo yaw)
  { float cy = cos(-${ry}); float sy = sin(-${ry});
    q = vec3(q.x*cy + q.z*sy, q.y, -q.x*sy + q.z*cy); }

  // Inverse X rotation (undo pitch)
  { float cx = cos(-${rx}); float sx = sin(-${rx});
    q = vec3(q.x, q.y*cx - q.z*sx, q.y*sx + q.z*cx); }

  return ${inputCall};
}`;
      }

      case 'repeatNode': {
        const inputFn = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallbackAdaptive(fn, node.id, 'repeatNode missing sdf', this._nodeOutputIs3D(node));
        const cX = Math.floor(node.params.countX  ?? 3);
        const cY = Math.floor(node.params.countY  ?? 3);
        const cZ = Math.floor(node.params.countZ  ?? 1);
        const sX = this._f(node.params.spacingX ?? 3);
        const sY = this._f(node.params.spacingY ?? 3);
        const sZ = this._f(node.params.spacingZ ?? 3);
        const hX = this._f(Math.floor(cX / 2));
        const hY = this._f(Math.floor(cY / 2));
        const hZ = this._f(Math.floor(cZ / 2));

        const edge      = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode  = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const inputIs3D = baseNode && this._nodeOutputIs3D(baseNode);

        if (!inputIs3D) {
          // 2D repeat — tile in XY plane only, ignore Z
          return `// repeatNode ${node.id}  (2D)
float ${fn}(vec2 p) {
  vec2 id = clamp(floor(p / vec2(${sX},${sY}) + 0.5),
                  vec2(-${hX},-${hY}),
                  vec2( ${hX}, ${hY}));
  vec2 rp = p - id * vec2(${sX},${sY});
  return ${inputFn}(rp);
}`;
        }

        return `// repeatNode ${node.id}  (3D)
float ${fn}(vec3 p) {
  vec3 id = clamp(floor(p / vec3(${sX},${sY},${sZ}) + 0.5),
                  vec3(-${hX},-${hY},-${hZ}),
                  vec3( ${hX}, ${hY}, ${hZ}));
  vec3 rp = p - id * vec3(${sX},${sY},${sZ});
  return ${inputFn}(rp);
}`;
      }

      case 'ifsBlend': {
        const inputFn = this._resolveInputFn(node, 'sdf');
        if (!inputFn) return this._fallbackAdaptive(fn, node.id, 'ifsBlend missing sdf', this._nodeOutputIs3D(node));

        const mode  = p.transformMode ?? 'affine';
        const iters = Math.max(1, Math.min(16, Math.round(p.iterations ?? 4)));

        const edge      = this.graph.getIncomingEdge(node.id, 'sdf');
        const baseNode  = edge ? this.graph.nodes.get(edge.fromNode) : null;
        const inputIs3D = baseNode && this._nodeOutputIs3D(baseNode);

        // ── fold2d: classic KIFS fold — q*scale - offset*(scale-1), scale>1
        if (mode === 'fold2d') {
          const envelope = p.foldEnvelope ?? 1;
          const rot   = this._uniformFloat(node, 'foldRotation', p.foldRotation ?? 0);
          const scale = this._uniformFloat(node, 'foldScale', Math.max(p.foldScale ?? 2, 1.0001));
          const offX  = this._uniformFloat(node, 'foldOffsetX', (p.foldOffsetX ?? 1) * envelope);
          const offY  = this._uniformFloat(node, 'foldOffsetY', (p.foldOffsetY ?? 1) * envelope);
          const dim   = inputIs3D ? 'vec3' : 'vec2';
          const callExpr = inputIs3D
            ? `${inputFn}(vec3(q.x, q.y, p.z))`
            : `${inputFn}(vec2(q.x, q.y))`;

          return `// ifsBlend node ${node.id}  (fold2d)
float ${fn}(${dim} p) {
  vec2 q = p.xy;
  float c = cos(-${rot}); float s = sin(-${rot});
  float scalePow = 1.0;
  for (int i = 0; i < ${iters}; i++) {
    q = abs(q);
    vec2 rq = vec2(q.x*c - q.y*s, q.x*s + q.y*c);
    q = rq * ${scale} - vec2(${offX}, ${offY}) * (${scale} - 1.0);
    scalePow *= ${scale};
  }
  float d = ${callExpr};
  return d / scalePow;
}`;
        }

        // ── fold3d: octant-sorted fold, always 3D output ────────────────────
        if (mode === 'fold3d') {
          const envelope = p.foldEnvelope ?? 1;
          const rotX  = this._uniformFloat(node, 'foldRotationX', p.foldRotation ?? 0);
          const rotY  = this._uniformFloat(node, 'foldRotationY', p.foldRotationY ?? 0);
          const scale = this._uniformFloat(node, 'foldScale', Math.max(p.foldScale ?? 2, 1.0001));
          const offX  = this._uniformFloat(node, 'foldOffsetX', (p.foldOffsetX ?? 1) * envelope);
          const offY  = this._uniformFloat(node, 'foldOffsetY', (p.foldOffsetY ?? 1) * envelope);
          const offZ  = this._uniformFloat(node, 'foldOffsetZ', (p.foldOffsetZ ?? 1) * envelope);
          const callExpr = inputIs3D ? `${inputFn}(q)` : `${inputFn}(q.xy)`;

          return `// ifsBlend node ${node.id}  (fold3d)
float ${fn}(vec3 p) {
  vec3 q = p;
  float cX = cos(-${rotX}); float sX = sin(-${rotX});
  float cY = cos(-${rotY}); float sY = sin(-${rotY});
  float scalePow = 1.0;
  for (int i = 0; i < ${iters}; i++) {
    q = abs(q);
    if (q.x < q.y) { float t0 = q.x; q.x = q.y; q.y = t0; }
    if (q.y < q.z) { float t0 = q.y; q.y = q.z; q.z = t0; }
    if (q.x < q.y) { float t0 = q.x; q.x = q.y; q.y = t0; }
    float ny = q.y*cX - q.z*sX; float nz = q.y*sX + q.z*cX;
    q.y = ny; q.z = nz;
    float nx = q.x*cY + q.z*sY; nz = -q.x*sY + q.z*cY;
    q.x = nx; q.z = nz;
    q = q*${scale} - vec3(${offX}, ${offY}, ${offZ}) * (${scale} - 1.0);
    scalePow *= ${scale};
  }
  float d = ${callExpr};
  return d / scalePow;
}`;
        }

        // ── affine (default) — matches NodeEvaluator.js's CPU defaults
        // and copySmoothness param exactly ──────────────────────────────
        const rot   = this._uniformFloat(node, 'ifsRotation', p.iterRotation ?? 0.3);
        const scale = this._uniformFloat(node, 'ifsScale', p.iterScale ?? 0.6);
        const offX  = this._uniformFloat(node, 'ifsOffsetX', p.iterOffsetX ?? 0.9);
        const offY  = this._uniformFloat(node, 'ifsOffsetY', p.iterOffsetY ?? 0.4);
        const sm    = this._uniformFloat(node, 'ifsSmoothness', p.copySmoothness ?? 0);
        const dim   = inputIs3D ? 'vec3' : 'vec2';
        const callExpr = inputIs3D
          ? `${inputFn}(vec3(tp.x, tp.y, p.z))`
          : `${inputFn}(vec2(tp.x, tp.y))`;

        return `// ifsBlend node ${node.id}  (affine)
float ${fn}(${dim} p) {
  vec2 tp = p.xy;
  float c = cos(${rot}); float s = sin(${rot});
  float d = 1e10;
  float scalePow = 1.0;
  for (int i = 0; i < ${iters}; i++) {
    float di = ${callExpr} / scalePow;
    d = (i == 0) ? di : rUnion(d, di, ${sm});
    float nx = ${scale}*(c*tp.x - s*tp.y) + ${offX};
    float ny = ${scale}*(s*tp.x + c*tp.y) + ${offY};
    tp = vec2(nx, ny);
    scalePow *= ${scale};
  }
  return d;
}`;
      }

      // Nodes without GLSL representation — skip.
      // identityMapper/polynomialMapper/sinusoidalMapper/exponentialMapper/
      // logarithmicMapper/powerMapper removed from this list — they are now
      // intercepted earlier in _generateNode() via MAPPER_TYPES and never
      // reach this switch at all.
      case 'outputNode':
      case 'periodicMapper': case 'temporalMapper': case 'recursiveMapper':
      case 'blendedMapper': case 'compositeMapper': case 'affineTransform':
      case 'timeNode': case 'oscillatorNode':
        return null;

      default:
        return this._fallback2D(fn, node.id, `unknown 2D type: ${node.type}`);
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  _fnName(nodeId) { return `sdf_${nodeId}`; }

  _resolveInputFns(node, portNames) {
    const fns = [];
    for (const portName of portNames) {
      const edge = this.graph.getIncomingEdge(node.id, portName);
      if (!edge) return null;
      fns.push(this._fnName(edge.fromNode));
    }
    return fns;
  }

 _generateBinaryBlendNode(node) {
    const fn = this._fnName(node.id);
    const p  = node.params || {};

    const fnA = this._resolveInputFn(node, 'sdfA');
    const fnB = this._resolveInputFn(node, 'sdfB');
    if (!fnA || !fnB) {
      return this._fallbackAdaptive(fn, node.id, `${node.type} missing inputs`, this._nodeOutputIs3D(node));
    }

    const edgeA = this.graph.getIncomingEdge(node.id, 'sdfA');
    const edgeB = this.graph.getIncomingEdge(node.id, 'sdfB');
    const nodeA  = edgeA ? this.graph.nodes.get(edgeA.fromNode) : null;
    const nodeB  = edgeB ? this.graph.nodes.get(edgeB.fromNode) : null;

    const aIs3D = nodeA && this._nodeOutputIs3D(nodeA);
    const bIs3D = nodeB && this._nodeOutputIs3D(nodeB);
    const dim   = (aIs3D || bIs3D) ? 'vec3' : 'vec2';

    const sm = this._f(p.smoothness ?? 8);
    // rBlend reads its operation from a param (like schurBlend); the three
    // legacy standalone types still read it from node.type directly.
    const op = node.type === 'rBlend' ? (p.operation ?? 'union') : null;
    const blendCall =
      (node.type === 'rIntersection' || op === 'intersection') ? `rIntersection(dA, dB, ${sm})` :
      (node.type === 'rDifference'   || op === 'difference')   ? `rDifference(dA, dB, ${sm})`   :
                                                                  `rUnion(dA, dB, ${sm})`;

    const tpDecl = dim === 'vec3'
      ? 'vec3 tp = p;'
      : 'vec2 tp = p;';

    const callA = dim === 'vec3'
      ? (aIs3D ? 'tp' : 'tp.xy')
      : 'tp';

    const callB = dim === 'vec3'
      ? (bIs3D ? 'tp' : 'tp.xy')
      : 'tp';

    // Painted-region gate — mirrors NodeEvaluator's identical maskFrom
    // treatment for these same four node types.
    const maskFrom = p.maskFrom ?? 'none';
    const gateHostNode = maskFrom === 'sdfB' ? nodeB : maskFrom === 'sdfA' ? nodeA : null;
    const maskFnName = gateHostNode ? this._maskFieldGLSLParent(gateHostNode) : null;
    const maskQueryArg = dim === 'vec3' ? 'tp' : 'vec3(tp, 0.0)';

    return `// ${node.type} node ${node.id}
float ${fn}(${dim} p) {
  ${tpDecl}
  float dA = ${fnA}(${callA});
  float dB = ${fnB}(${callB});
  float blended = ${blendCall};
${maskFnName ? `  float mw = ${maskFnName}(${maskQueryArg});
  float base = ${maskFrom === 'sdfB' ? 'dB' : 'dA'};
  return base + (blended - base) * mw;` : '  return blended;'}
}`;
  }

  /**
   * Emit a float value as either a baked constant or a uniform.
   * If the param is time-varying, emit a uniform and record the value.
   * @param {object} node      The node owning this param
   * @param {string} paramName The param name
   * @param {number} value     Current JS value
   */
  _fp(node, paramName, value) {
    // Check if this node is time-varying
    const spec = node._spec || {};
    if (spec.timeVarying) {
      const uName = `u_${node.id}_${paramName}`;
      this.uniforms.set(uName, value);
      return uName;
    }
    return this._f(value);
  }

  /**
   * Register a plain numeric threshold (NOT frame/anchor geometry) as a
   * GLSL uniform instead of a baked literal. This is what lets a slider
   * like depth/regionSize/falloffRadius update at render time via a cheap
   * gl.uniform1f call, instead of forcing a full shader recompile on
   * every settle — recompiling a shader this size (up to 64 unrolled mask
   * terms, 6-frame embed unroll) is the actual source of the freeze
   * during rapid slider adjustment, not per-pixel/per-step runtime cost.
   */
  _uniformFloat(node, key, value) {
    const name = `u_${node.id}_${key}`;
    this.uniforms.set(name, value);
    this._uniformDecls.add(name);
    return name;
  }

  _f(v) {
    if (!isFinite(v)) return '1e10';
    let s = Number(v).toFixed(7);
    if (!s.includes('.')) s += '.0';
    // Wrap negative literals in parentheses so they never produce a double
    // operator when interpolated into arithmetic expressions.
    // Example: without wrapping,  a - _f(-1.87)  →  a--1.87  (GLSL parse error)
    //          with wrapping,     a - _f(-1.87)  →  a-(-1.87)  (valid GLSL)
    if (s.startsWith('-')) return `(${s})`;
    return s;
  }

  _resolveInputFn(node, portName) {
    const edge = this.graph.getIncomingEdge(node.id, portName);
    if (!edge) return null;
    return this._fnName(edge.fromNode);
  }

  _fallback2D(fn, nodeId, reason) {
    return `// FALLBACK 2D node ${nodeId}: ${reason}
float ${fn}(vec2 p) { return 1e10; }`;
  }

  _fallback3D(fn, nodeId, reason) {
    return `// FALLBACK 3D node ${nodeId}: ${reason}
float ${fn}(vec3 p) { return 1e10; }`;
  }

  // Dimension-aware fallback — emits the correct signature based on
  // whether the node's input chain is 3D
  _fallbackAdaptive(fn, nodeId, reason, is3D) {
    return is3D
      ? this._fallback3D(fn, nodeId, reason)
      : this._fallback2D(fn, nodeId, reason);
  }

  _topologicalSort() {
    const visited = new Set();
    const order   = [];
    const visit   = (nodeId) => {
      if (visited.has(nodeId)) return;
      visited.add(nodeId);
      this.graph.edges.forEach(edge => {
        if (edge.toNode === nodeId) visit(edge.fromNode);
      });
      order.push(nodeId);
    };
    this.graph.nodes.forEach((_, id) => visit(id));
    return order;
  }

  /**
   * BFS backward from outputNode's connected 'sdf' inputs, following
   * EVERY incoming edge regardless of port name (sdf, hostSdf, guestSdf,
   * mapper, sdfA, sdfB, base, mapperA, mapperB, ...) — anything that some
   * chain of edges ultimately feeds into the rendered output. Used by
   * generate() to skip GLSL generation for nodes sitting in the graph but
   * not actually wired to anything downstream, so adding/editing an
   * unlinked node never changes the generated shader source string (and
   * therefore never triggers a needless recompile).
   */
  _computeReachableNodes(outputNode) {
    const reachable = new Set();
    const stack = [];
    this.graph.getAllIncomingEdges(outputNode.id, 'sdf').forEach(e => stack.push(e.fromNode));
    while (stack.length > 0) {
      const id = stack.pop();
      if (reachable.has(id)) continue;
      reachable.add(id);
      this.graph.edges.forEach(edge => {
        if (edge.toNode === id) stack.push(edge.fromNode);
      });
    }
    return reachable;
  }
}