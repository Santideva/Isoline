// src/hseg/glslPeriodicFoldBackend.js
//
// HSEG -> GLSL backend for the 'periodicFold' mapper — see
// periodicFoldGeometry.js (CPU construction + semantic tag) and
// HSEGCompiler.js's periodicFold entries in MAPPER_REQUIRED_ORDER /
// MAPPER_FIELD_DEMANDS / _applyMapperBoundsPolicy.
//
// Pure extraction of GLSLEvaluator's former private _buildTilingFoldGLSL
// method — same fold formulas, unchanged — as a standalone, IR-parameter-
// driven backend function, matching the established pattern of
// glslEmbedBackend.js (this module owns WHAT GLSL text a periodicFold
// mapper emits; GLSLEvaluator owns HOW its own stateful services —
// number formatting via ctx.f — work).
//
// ── The double-fold bug this backend's CALLER must avoid ────────────
// This function only emits the FOLD itself — it has no opinion about
// which host function the caller subsequently evaluates the folded
// point against. The caller (GLSLEvaluator._generateEmbedNode) MUST
// call the tiling node's OWN 'sdf' INPUT function (the unfolded base
// shape) on the resulting foldedP, never the tiling node's own
// self-folding generated function (sdf_<tilingNodeId>) — that function
// already folds internally (see _generate2DNode's tilingNode case), so
// applying this fold AND THEN calling the self-folding function would
// fold the point twice. Twice-folding is not idempotent whenever
// offsetX/offsetY are nonzero (this fold subtracts the offset going in
// and never adds it back), silently misplacing any decoration on an
// offset tiling host — the identical bug fixed on the CPU side in
// Task 3.3 (see NodeEvaluator.js's embedNode case and
// periodicFoldGeometry.js's own module header).
//
// Z is deliberately NOT folded here, matching buildTilingFoldFn's own
// CPU behavior exactly (periodZ/countZ are accepted, tagged structural
// parameters — see periodicFoldGeometry.js — but never applied) — this
// is a pure extraction, not a scope expansion.

/**
 * @param {object} params  periodicFold's own tagged semantic parameters:
 *   { lattice, periodX, periodY, periodZ, offsetX, offsetY, extent,
 *     countX, countY, countZ }
 * @param {object} ctx  { f: (n) => string } — GLSLEvaluator's number
 *   formatter, supplied the same way glslEmbedBackend.js's ctx is.
 * @returns {string} GLSL text that folds a local variable named
 *   `foldedP` in place — the caller must declare `vec3 foldedP = p;`
 *   before this text and read `foldedP.x`/`foldedP.y` afterward. Matches
 *   emitEmbedGLSL/emitStrokeReliefGLSL's own tilingFoldGLSL convention
 *   exactly, so this can be dropped into their existing
 *   `${tilingFoldGLSL ? tilingFoldGLSL : ''}` slot unchanged.
 */
export function emitPeriodicFoldGLSL(params, ctx) {
  const lattice = params.lattice ?? 'square';
  const pX = ctx.f(params.periodX ?? 3);
  const pY = ctx.f(params.periodY ?? 3);
  const oX = ctx.f(params.offsetX ?? 0);
  const oY = ctx.f(params.offsetY ?? 0);
  const finite = (params.extent ?? 'infinite') === 'finite';
  const hx = ctx.f(Math.floor(Math.round(params.countX ?? 3) / 2));
  const hy = ctx.f(Math.floor(Math.round(params.countY ?? 3) / 2));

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
  // Infinite lattices — identical formulas to the finite branch's own
  // fold, without the clamp.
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
 * Emit GLSL that undoes a tiling node's OWN position/rotation/scale on
 * `foldedP` IN PLACE — the POINT-half counterpart to emitPeriodicFoldGLSL,
 * which must run BEFORE it (periodX/Y/offsetX/Y are defined in the tiling
 * node's own local frame). Mirrors GLSLEvaluator's _wrapWithNodeTransform
 * 3D point-transform block exactly — this is the same operation every
 * other node gets via that wrapper, reproduced here because the
 * periodicFold construction calls the tiling node's base shape directly,
 * bypassing that wrapper.
 *
 * The corresponding VALUE-half (iso-correction, the tiling node's own
 * mapper, and its own scale — applied AFTER the fold and the base shape
 * call) is emitted separately by GLSLEvaluator itself, as a small wrapper
 * function around the base shape's call — see GLSLEvaluator's
 * tilingHostWrapperGLSL.
 *
 * @param {object} transform  a tilingNode's node.transform. Caller should
 *   skip calling this entirely when isIdentityTransform(transform) is
 *   true (matching every other identity fast-path in this codebase).
 * @param {object} ctx  { f: (n) => string }
 * @returns {string} GLSL mutating a local `foldedP` variable in place.
 */
export function emitHostTransformPrefixGLSL(transform, ctx) {
  const tx  = ctx.f(transform.posX    ?? 0);
  const ty  = ctx.f(transform.posY    ?? 0);
  const tz  = ctx.f(transform.posZ    ?? 0);
  const pvx = ctx.f(transform.pivotX  ?? 0);
  const pvy = ctx.f(transform.pivotY  ?? 0);
  const pvz = ctx.f(transform.pivotZ  ?? 0);
  const rx  = ctx.f(transform.rotateX ?? 0);
  const ry  = ctx.f(transform.rotateY ?? 0);
  const rz  = ctx.f(transform.rotateZ ?? 0);
  const rawScale  = transform.scale ?? 1;
  const safeScale = Math.abs(rawScale) > 1e-6 ? rawScale : 1e-6;
  const sc  = ctx.f(safeScale);

  return `
  // tiling host's OWN position/rotation/scale, undone BEFORE the periodic
  // fold below — see this function's own header for why this must run
  // first, not after.
  { vec3 q = foldedP - vec3(${tx}, ${ty}, ${tz}) - vec3(${pvx}, ${pvy}, ${pvz});
    { float cz = cos(-${rz}); float sz = sin(-${rz});
      q = vec3(q.x*cz - q.y*sz, q.x*sz + q.y*cz, q.z); }
    { float cy = cos(-${ry}); float sy = sin(-${ry});
      q = vec3(q.x*cy + q.z*sy, q.y, -q.x*sy + q.z*cy); }
    { float cx = cos(-${rx}); float sx = sin(-${rx});
      q = vec3(q.x, q.y*cx - q.z*sx, q.y*sx + q.z*cx); }
    q = q / ${sc} + vec3(${pvx}, ${pvy}, ${pvz});
    foldedP = q; }
`;
}