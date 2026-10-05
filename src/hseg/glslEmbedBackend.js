// src/hseg/glslEmbedBackend.js
//
// HSEG -> GLSL backend for the guest-projection embed construction
// (anchor-mode and mask-mode). Targets PROVEN CPU HSEG SEMANTICS as the
// authority — per the settled principle:
//
//   Legacy GLSL   = evidence of existing behavior (reference/migration aid)
//   CPU HSEG      = evidence of CORRECT intended semantics (already
//                   equivalence-proven, already corrected for the
//                   antipodal/degenerate-frame case)
//
// ONE deliberate, documented divergence from legacy GLSL exists here —
// see the `if (sumW <= 1e-8) return dHost;` / `if (nLen <= 1e-6) return
// dHost;` guards below, replacing legacy's `resolved`/bestFrame
// substitution fallback, which is the confirmed root cause of the
// antipodal rendering artifact. This backend reproduces the FIXED CPU
// semantics (evaluateBlendedFrame {valid:false} -> region inactive ->
// host passthrough), not the legacy defect.
//
// ── The frame-count / IR distinction (read before modifying) ────────────
// irChild.mapper.parameters.frames (tagged onto the IR by
// guestProjectionGeometry.js / maskGuestProjectionGeometry.js) is CPU-
// QUALITY semantic data — up to 6 frames, real structural content for
// fingerprinting/CSE/bounds. It is DELIBERATELY NOT what drives this
// file's unrolled shader body. GLSL has a hard, already-documented
// backend constraint (ANGLE compile-time cost) capping the unroll at
// HSEG_GLSL_MAX_EMBED_FRAMES — a BACKEND CAPABILITY BOUNDARY, the same
// category as a differential-order boundary, not a semantic fact of the
// construction. The correctly-capped frames/bandwidth (already computed
// by GLSLEvaluator, via the SAME buildAdaptiveFrameField/
// deriveEmbedFramesFromMask calls, with maxFrames explicitly set to this
// constant) are passed in directly via `construction.glslFrames`/
// `glslBandwidth` — NEVER derived by slicing the IR's own frame data,
// which would silently reintroduce the exact "3 frames, 6-frame
// bandwidth" bug already found and fixed once in this codebase.
//
// ── ctx: what GLSL-generation SERVICES this backend needs from the
// caller (GLSLEvaluator), vs. what THIS FILE decides to emit ──────────
// This module owns WHAT semantics get emitted. `ctx` owns HOW GLSLEvaluator's
// stateful services (uniform registration, mask-function generation,
// number formatting) work — GLSLEvaluator constructs ctx and this file
// never touches GLSLEvaluator internals directly, never duplicates
// _maskFieldGLSL/_uniformFloat.

export const HSEG_GLSL_MAX_EMBED_FRAMES = 3; // single source of truth — GLSLEvaluator imports this rather than maintaining a separately-declared "must match" constant.

const FAR_SENTINEL = { x: 1e6, y: 1e6, z: 1e6 };

function _f3(ctx, v) {
  return `vec3(${ctx.f(v.x)}, ${ctx.f(v.y)}, ${ctx.f(v.z)})`;
}

/**
 * @param {object} construction
 * @param {number} construction.nodeId
 * @param {string} construction.fnName        this node's own output GLSL function name
 * @param {string} construction.hostFnName    GLSL function name for the host SDF
 * @param {string|null} construction.tilingFoldGLSL  pre-computed tiling-fold prelude,
 *   passed through VERBATIM, unchanged — coordinate-mapping unification
 *   is Step 4c's scope, not this file's.
 * @param {Array} construction.guests   ONE ENTRY PER SIBLING, in the SAME
 *   array order the CPU HSEG tree folds them in (left-to-right — matches
 *   GeometryNode.js's evaluateGeometryNode exactly). Each entry:
 *   {
 *     guestFnName, regionKind, operation, depth, edgeSoftness,
 *     seamSmoothness, regionSizeValue, glslFrames, glslBandwidth,
 *     regionBounds, maskWeight,
 *   } — same shape/meaning as the fields documented in the previous
 *   (single-guest) version of this function; now one full set PER GUEST,
 *   since each guest may be independently parameterized (a real fact:
 *   NodeEvaluator's guestConfigs[i] already allows this on the CPU side).
 * @param {object} ctx  see module header.
 * @returns {string} complete GLSL function text.
 */
export function emitEmbedGLSL(construction, ctx) {
  const { nodeId, fnName, hostFnName, tilingFoldGLSL, guests } = construction;
  if (!Array.isArray(guests) || guests.length === 0) {
    throw new Error(`glslEmbedBackend.emitEmbedGLSL: node ${nodeId} has no guests — caller must not invoke this with an empty guest list.`);
  }

  const nodeLike = { id: nodeId };

  // Per-guest block. NOTHING here early-returns the whole function — a
  // rejected/inactive guest must never prevent LATER guests from still
  // being evaluated and folded, per the settled per-guest-guard shape.
  // absDHost is computed ONCE, above (shared, guest-independent); each
  // guest tests it against its OWN depth threshold inside its own block —
  // a single shared depth early-out is NOT valid once guests may have
  // independently different `depth` values (see this function's own
  // scope note in the module header for why this diverges structurally
  // from the single-guest version).
  const guestBlocks = guests.map((g, gi) => {
    const suf = `_g${gi}`; // suffix — keeps every guest's locals from colliding in one function body
    const depthVal = ctx.uniformFloat(nodeLike, `hsegEmbedDepth${suf}`, g.depth ?? 0.3);
    const edgeSoftnessClamped = Math.min(Math.max(g.edgeSoftness ?? 0.25, 0), 0.9);
    const innerFracVal = ctx.uniformFloat(nodeLike, `hsegEmbedInnerFrac${suf}`, 1 - edgeSoftnessClamped);
    const seamSm = ctx.uniformFloat(nodeLike, `hsegEmbedSeamSm${suf}`, g.seamSmoothness ?? 0);
    const rs = ctx.uniformFloat(nodeLike, `hsegEmbedRegionSize${suf}`, g.regionSizeValue);
    const hStr = ctx.f(g.glslBandwidth);

    const frames = g.glslFrames.slice(0, HSEG_GLSL_MAX_EMBED_FRAMES);
    while (frames.length < HSEG_GLSL_MAX_EMBED_FRAMES) {
      frames.push({ c0: FAR_SENTINEL, T: { x: 1, y: 0, z: 0 }, B: { x: 0, y: 0, z: 1 }, N: { x: 0, y: 1, z: 0 }, Sxx: 0, Sxy: 0, Syy: 0 });
    }

    const frameDecls = frames.map((f, i) => `
    vec3 fc${suf}_${i}  = ${_f3(ctx, f.c0)};
    vec3 fT${suf}_${i}  = ${_f3(ctx, f.T)};
    vec3 fB${suf}_${i}  = ${_f3(ctx, f.B)};
    vec3 fN${suf}_${i}  = ${_f3(ctx, f.N)};
    float fSxx${suf}_${i} = ${ctx.f(f.Sxx)};
    float fSxy${suf}_${i} = ${ctx.f(f.Sxy)};
    float fSyy${suf}_${i} = ${ctx.f(f.Syy)};`);

    const blendTerms = frames.map((f, i) => `
    { vec3 dd = foldedP - fc${suf}_${i};
      float dist = length(dd);
      float r = dist / ${hStr};
      float ww = r >= 1.0 ? 0.0 : (1.0-r)*(1.0-r)*(1.0-r)*(1.0-r)*(4.0*r+1.0);
      sumW${suf}  += ww;
      c0sum${suf} += ww * fc${suf}_${i};
      Nsum${suf}  += ww * fN${suf}_${i};
      Tsum${suf}  += ww * fT${suf}_${i};
      Hrow0${suf} += ww * vec3(
        fSxx${suf}_${i}*fT${suf}_${i}.x*fT${suf}_${i}.x + fSyy${suf}_${i}*fB${suf}_${i}.x*fB${suf}_${i}.x + 2.0*fSxy${suf}_${i}*fT${suf}_${i}.x*fB${suf}_${i}.x,
        fSxx${suf}_${i}*fT${suf}_${i}.x*fT${suf}_${i}.y + fSyy${suf}_${i}*fB${suf}_${i}.x*fB${suf}_${i}.y + fSxy${suf}_${i}*(fT${suf}_${i}.x*fB${suf}_${i}.y + fT${suf}_${i}.y*fB${suf}_${i}.x),
        fSxx${suf}_${i}*fT${suf}_${i}.x*fT${suf}_${i}.z + fSyy${suf}_${i}*fB${suf}_${i}.x*fB${suf}_${i}.z + fSxy${suf}_${i}*(fT${suf}_${i}.x*fB${suf}_${i}.z + fT${suf}_${i}.z*fB${suf}_${i}.x)
      );
      Hrow1${suf} += ww * vec3(
        fSxx${suf}_${i}*fT${suf}_${i}.x*fT${suf}_${i}.y + fSyy${suf}_${i}*fB${suf}_${i}.x*fB${suf}_${i}.y + fSxy${suf}_${i}*(fT${suf}_${i}.x*fB${suf}_${i}.y + fT${suf}_${i}.y*fB${suf}_${i}.x),
        fSxx${suf}_${i}*fT${suf}_${i}.y*fT${suf}_${i}.y + fSyy${suf}_${i}*fB${suf}_${i}.y*fB${suf}_${i}.y + 2.0*fSxy${suf}_${i}*fT${suf}_${i}.y*fB${suf}_${i}.y,
        fSxx${suf}_${i}*fT${suf}_${i}.y*fT${suf}_${i}.z + fSyy${suf}_${i}*fB${suf}_${i}.y*fB${suf}_${i}.z + fSxy${suf}_${i}*(fT${suf}_${i}.y*fB${suf}_${i}.z + fT${suf}_${i}.z*fB${suf}_${i}.y)
      );
      Hrow2${suf} += ww * vec3(
        fSxx${suf}_${i}*fT${suf}_${i}.x*fT${suf}_${i}.z + fSyy${suf}_${i}*fB${suf}_${i}.x*fB${suf}_${i}.z + fSxy${suf}_${i}*(fT${suf}_${i}.x*fB${suf}_${i}.z + fT${suf}_${i}.z*fB${suf}_${i}.x),
        fSxx${suf}_${i}*fT${suf}_${i}.y*fT${suf}_${i}.z + fSyy${suf}_${i}*fB${suf}_${i}.y*fB${suf}_${i}.z + fSxy${suf}_${i}*(fT${suf}_${i}.y*fB${suf}_${i}.z + fT${suf}_${i}.z*fB${suf}_${i}.y),
        fSxx${suf}_${i}*fT${suf}_${i}.z*fT${suf}_${i}.z + fSyy${suf}_${i}*fB${suf}_${i}.z*fB${suf}_${i}.z + 2.0*fSxy${suf}_${i}*fT${suf}_${i}.z*fB${suf}_${i}.z
      );
    }`);

    const blendCall = g.operation === 'engrave'
      ? `(-rUnion(-dHost, dGuest${suf}, ${seamSm}))`
      : `rUnion(dHost, dGuest${suf}, ${seamSm})`;

    let aabbGuardCond = 'false';
    if (g.regionBounds && g.regionBounds.state === 'finite' && g.regionBounds.box) {
      const b = g.regionBounds.box;
      aabbGuardCond = `(foldedP.x < ${ctx.f(b.minX)} || foldedP.x > ${ctx.f(b.maxX)} ||
        foldedP.y < ${ctx.f(b.minY)} || foldedP.y > ${ctx.f(b.maxY)} ||
        foldedP.z < ${ctx.f(b.minZ)} || foldedP.z > ${ctx.f(b.maxZ)})`;
    }

    let maskWeightOverrideGLSL = '';
    if (g.maskWeight && !g.maskWeight.isFlood) {
      const maskFnName = ctx.maskFieldFn(g.maskWeight.hostNode, g.maskWeight.mask, g.maskWeight.cacheKey);
      if (maskFnName) {
        maskWeightOverrideGLSL = `      w${suf} = ${maskFnName}(${tilingFoldGLSL ? 'foldedP' : 'p'});`;
      }
    }

    return `
  // ── guest ${gi} (${g.regionKind}) ──────────────────────────────────
  {
    bool skip${suf} = absDHost >= ${depthVal} || ${aabbGuardCond};
    if (!skip${suf}) {
${frameDecls.join('\n')}

      float sumW${suf} = 0.0;
      vec3 c0sum${suf} = vec3(0.0);
      vec3 Nsum${suf}  = vec3(0.0);
      vec3 Tsum${suf}  = vec3(0.0);
      vec3 Hrow0${suf} = vec3(0.0);
      vec3 Hrow1${suf} = vec3(0.0);
      vec3 Hrow2${suf} = vec3(0.0);
${blendTerms.join('\n')}

      // CORRECTED vs. legacy GLSL — see module header. Degenerate/
      // invalid frame reconstruction => THIS GUEST is inactive here
      // (skip${suf} stays effectively true for this guest's contribution),
      // never a substitute-frame fallback.
      if (sumW${suf} > 1e-8) {
        vec3 c0b${suf} = c0sum${suf} / sumW${suf};
        vec3 NbRaw${suf} = Nsum${suf} / sumW${suf};
        float nLen${suf} = length(NbRaw${suf});
        if (nLen${suf} > 1e-6) {
          vec3 Nb${suf} = NbRaw${suf} / nLen${suf};
          vec3 Traw${suf} = Tsum${suf} / sumW${suf};
          float tDotN${suf} = dot(Traw${suf}, Nb${suf});
          vec3 Tb0${suf} = Traw${suf} - tDotN${suf} * Nb${suf};
          float tLen${suf} = length(Tb0${suf});
          vec3 Tb${suf};
          if (tLen${suf} < 1e-6) {
            vec3 helper${suf} = (abs(Nb${suf}.y) < 0.99) ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
            Tb${suf} = normalize(cross(helper${suf}, Nb${suf}));
          } else {
            Tb${suf} = Tb0${suf} / tLen${suf};
          }
          vec3 Bb${suf} = cross(Nb${suf}, Tb${suf});

          mat3 Hb${suf} = mat3(Hrow0${suf}, Hrow1${suf}, Hrow2${suf}) / sumW${suf};
          vec3 HT${suf} = Hb${suf} * Tb${suf};
          vec3 HB${suf} = Hb${suf} * Bb${suf};
          float Sxxb${suf} = dot(Tb${suf}, HT${suf});
          float Syyb${suf} = dot(Bb${suf}, HB${suf});
          float Sxyb${suf} = dot(Tb${suf}, HB${suf});

          vec3 dd2${suf} = foldedP - c0b${suf};
          float lx${suf} = dot(dd2${suf}, Tb${suf});
          float ly${suf} = dot(dd2${suf}, Bb${suf});
          float lz${suf} = dot(dd2${suf}, Nb${suf});
          float sag${suf} = 0.5 * (Sxxb${suf}*lx${suf}*lx${suf} + 2.0*Sxyb${suf}*lx${suf}*ly${suf} + Syyb${suf}*ly${suf}*ly${suf});
          float lzCorrected${suf} = lz${suf} - sag${suf};

          float tangentialR${suf} = sqrt(lx${suf}*lx${suf} + ly${suf}*ly${suf});
          if (tangentialR${suf} < ${rs}) {
            float dGuest${suf} = ${g.guestFnName}(vec3(lx${suf}, ly${suf}, lzCorrected${suf}));
            float embedded${suf} = ${blendCall};

            float innerR${suf} = ${rs} * ${innerFracVal};
            float innerD${suf} = ${depthVal} * ${innerFracVal};

            float wT${suf} = 1.0;
            if (tangentialR${suf} > innerR${suf}) {
              float x = (tangentialR${suf} - innerR${suf}) / (${rs} - innerR${suf});
              wT${suf} = 1.0 - x*x*(3.0-2.0*x);
            }
            float wD${suf} = 1.0;
            if (absDHost > innerD${suf}) {
              float x = (absDHost - innerD${suf}) / (${depthVal} - innerD${suf});
              wD${suf} = 1.0 - x*x*(3.0-2.0*x);
            }
            float w${suf} = wT${suf} * wD${suf};
${maskWeightOverrideGLSL}
            // FOLD — matches GeometryNode.js's default blendOperator
            // exactly: hostValue + (childValue - hostValue) * weight,
            // applied against the RUNNING result, left-to-right —
            // identical to evaluateGeometryNode's own fold order.
            result = result + (embedded${suf} - result) * w${suf};
          }
        }
      }
    }
  }`;
  });

  return `// embedNode ${nodeId} [HSEG]  (${guests.length} guest${guests.length === 1 ? '' : 's'}, true-sibling fold)
float ${fnName}(vec3 p) {
  vec3 foldedP = p;
${tilingFoldGLSL ? tilingFoldGLSL : ''}
  float dHost = ${hostFnName}(${tilingFoldGLSL ? 'foldedP' : 'p'});
  float absDHost = abs(dHost);
  float result = dHost;
${guestBlocks.join('\n')}
  return result;
}`;
} 

/**
 * HSEG -> GLSL backend for the no-guest stroke-relief construction. Pure
 * port — no known defect exists in legacy's stroke-relief formula (unlike
 * guest-projection's antipodal case), so this reproduces it exactly,
 * driven by real IR parameters instead of node.params directly.
 *
 * @param {object} construction
 * @param {number} construction.nodeId
 * @param {string} construction.fnName
 * @param {string} construction.hostFnName
 * @param {string|null} construction.tilingFoldGLSL
 * @param {'emboss'|'engrave'} construction.operation   from region.parameters
 * @param {number} construction.width                    from region.parameters
 * @param {number} construction.depth                     from region.parameters
 * @param {number} construction.edgeSoftness               from region.parameters
 * @param {number} construction.seamSmoothness             from region.parameters
 * @param {string} construction.maskDistFnName   ALREADY-generated GLSL
 *   function name for mask distance — supplied by the caller (mask
 *   content is external-dependency state, resolved by GLSLEvaluator via
 *   ctx.maskDistFn, never derived from IR content — same category as
 *   glslFrames in emitEmbedGLSL).
 * @param {object} ctx  see module header (uses ctx.f, ctx.uniformFloat only).
 */
export function emitStrokeReliefGLSL(construction, ctx) {
  const { nodeId, fnName, hostFnName, tilingFoldGLSL, operation, width, depth, edgeSoftness, seamSmoothness, maskDistFnName } = construction;
  const nodeLike = { id: nodeId };

  const wStroke = ctx.uniformFloat(nodeLike, 'hsegStrokeWidth', Math.max(width ?? 0.06, 1e-4));
  const dStroke = ctx.uniformFloat(nodeLike, 'hsegStrokeDepth', Math.max(depth ?? 0.08, 1e-4));
  const softStroke = Math.min(Math.max(edgeSoftness ?? 0.15, 0), 0.9);
  const seamStroke = ctx.uniformFloat(nodeLike, 'hsegStrokeSeamSm', seamSmoothness ?? 0);
  const wStrokeNum = Math.max(width ?? 0.06, 1e-4);
  const coreRNum = wStrokeNum * (1 - softStroke);
  const coreRVal = ctx.uniformFloat(nodeLike, 'hsegStrokeCoreR', coreRNum);

  const combineCall = operation === 'engrave'
    ? `(-rUnion(-dHost, relief, ${seamStroke}))`
    : `rUnion(dHost, relief, ${seamStroke})`;

  return `// embedNode ${nodeId} [HSEG]  (${operation}, no-guest stroke relief)
float ${fnName}(vec3 p) {
  vec3 foldedP = p;
${tilingFoldGLSL ? tilingFoldGLSL : ''}
  float dHost = ${hostFnName}(${tilingFoldGLSL ? 'foldedP' : 'p'});
  float rejectBeyond = ${wStroke} + ${dStroke};
  if (abs(dHost) >= rejectBeyond) return dHost;
  float dist = ${maskDistFnName}(${tilingFoldGLSL ? 'foldedP' : 'p'});
  if (dist >= rejectBeyond) return dHost;
  float relief = max(dist - ${wStroke}, abs(dHost) - ${dStroke});
  float combined = ${combineCall};
  float edgeW = 1.0;
  if (dist > ${coreRVal}) {
    float x = min(1.0, (dist - ${coreRVal}) / max(${wStroke} - ${coreRVal}, 1e-4));
    edgeW = 1.0 - x*x*(3.0-2.0*x);
  }
  return dHost + (combined - dHost) * edgeW;
}`;
}