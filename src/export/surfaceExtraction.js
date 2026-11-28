// src/export/surfaceExtraction.js
//
// ── Export, step B1: READING THE SCENE ───────────────────────────────────────
//
// For any small ball in space this module answers: "what are the lowest and highest values the scene can take
// anywhere inside this ball?" If lo > 0 or hi < 0, the surface cannot be in the ball, so the export may skip it.
// Every block has its own rule that turns its inputs' answers into its own answer, and every answer carries a label:
//
//   proven          the rule is derived from the block's code (and the audit test tries to disprove it)
//   estimated       the rule uses a speed limit MEASURED by sampling, times a safety margin 1.5. Not a proof.
//   notGuaranteed   nothing can be said (the answer is "anything")
//
// A ball is { c: {x, y, z}, r }. An answer is { lo, hi, label }.
// This file only READS the scene. It builds no mesh (that is step B3).

import { weightedRUnion, weightedRIntersection, weightedRDifference } from '../utils/SDFBlending.js';
import { createPolynomialMapping, createSinusoidalMapping } from '../utils/DistanceMapping.js';
import { applyInverseTransform3D, isIdentityTransform } from '../utils/transform3D.js';
import { maskHasContent, evaluateMaskDistance, computeMaskDomeRadius, maskToParentSpace } from '../utils/surfaceMask.js';
import { getImportedAsset } from '../import/ImportGeometry.js';
import { NodeGraph } from '../graph/NodeGraph.js';
import { NodeEvaluator } from '../graph/NodeEvaluator.js';
import { meshToSTL as writeSTL } from '../utils/stlExport.js';

export const LABEL = Object.freeze({ PROVEN: 'proven', ESTIMATED: 'estimated', NOT_GUARANTEED: 'notGuaranteed' });
const RANK = { proven: 0, estimated: 1, notGuaranteed: 2 };
const worse = (a, b) => (RANK[a] >= RANK[b] ? a : b);

// ── small interval helpers ───────────────────────────────────────────────────
const FULL = (label = LABEL.NOT_GUARANTEED) => ({ lo: -Infinity, hi: Infinity, label });
const finiteIv = (r) => Number.isFinite(r.lo) && Number.isFinite(r.hi);
const fixNaN = (r) => (Number.isNaN(r.lo) || Number.isNaN(r.hi) ? FULL(r.label) : r);
const addI = (a, b) => fixNaN({ lo: a.lo + b.lo, hi: a.hi + b.hi, label: worse(a.label, b.label) });
const shiftI = (a, d) => fixNaN({ lo: a.lo + d, hi: a.hi + d, label: a.label });
const scaleI = (a, k) => {
  if (k === 0) return { lo: 0, hi: 0, label: a.label };
  const x = a.lo * k, y = a.hi * k;
  return fixNaN({ lo: Math.min(x, y), hi: Math.max(x, y), label: a.label });
};
const hullI = (a, b) => ({ lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi), label: worse(a.label, b.label) });

const makeRng = (seed) => { let s = (seed >>> 0) || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; };

const distToBox = (c, b) => {
  const dx = Math.max(b.minX - c.x, 0, c.x - b.maxX);
  const dy = Math.max(b.minY - c.y, 0, c.y - b.maxY);
  const z = c.z || 0, dz = Math.max(b.minZ - z, 0, z - b.maxZ);
  return Math.hypot(dx, dy, dz);
};

/** value at the ball's centre, plus or minus (speed limit L x radius). L = 1 for an exact distance field. */
function leafBound(fn, ball, L, time, label = LABEL.PROVEN) {
  const v = fn(ball.c, [], time);
  if (Number.isNaN(v)) return FULL(LABEL.NOT_GUARANTEED);
  if (!Number.isFinite(v)) return { lo: v, hi: v, label };          // +-Infinity: empty (or full) space
  return { lo: v - L * ball.r, hi: v + L * ball.r, label };
}

/**
 * Largest slope seen between random point pairs. Used for ESTIMATED labels only: sampling can miss a spike, so the
 * result is multiplied by a safety margin and never called a proof.
 */
export function measureSlope(fn, sampler, { samples = 1200, seed = 1, steps = [0.003, 0.02], diag = 1 } = {}) {
  const rng = makeRng(seed);
  let max = 0, used = 0, bad = 0;
  for (let i = 0; i < samples; i++) {
    const p = sampler(rng);
    if (!p) continue;
    let dx = rng() * 2 - 1, dy = rng() * 2 - 1, dz = rng() * 2 - 1;
    const l = Math.hypot(dx, dy, dz) || 1; dx /= l; dy /= l; dz /= l;
    const v0 = fn(p);
    if (!Number.isFinite(v0)) { bad++; continue; }
    for (const s of steps) {
      const h = s * diag;
      const v1 = fn({ x: p.x + dx * h, y: p.y + dy * h, z: (p.z || 0) + dz * h });
      if (!Number.isFinite(v1)) { bad++; continue; }
      used++;
      const sl = Math.abs(v1 - v0) / h;
      if (sl > max) max = sl;
    }
  }
  return { max, used, bad };
}

// ═════════════════════════════════════════════════════════════════════════════
// Mappers (distance remapping): an interval of input distances -> an interval of mapped distances
// ═════════════════════════════════════════════════════════════════════════════

function windowedInterval(fn, L, b, lo, hi) {
  // Far from the surface (|d| >= band) a windowed mapper leaves d unchanged; inside the band it is Lipschitz with L.
  const parts = [];
  if (lo < -b) parts.push({ lo, hi: Math.min(hi, -b) });
  if (hi > b) parts.push({ lo: Math.max(lo, b), hi });
  const ml = Math.max(lo, -b), mh = Math.min(hi, b);
  if (ml <= mh) {
    const v = fn((ml + mh) / 2), half = (mh - ml) / 2;
    if (!Number.isFinite(v)) return { lo: -Infinity, hi: Infinity, label: LABEL.NOT_GUARANTEED, weak: false };
    parts.push({ lo: v - L * half, hi: v + L * half });
  }
  return { lo: Math.min(...parts.map(q => q.lo)), hi: Math.max(...parts.map(q => q.hi)), label: LABEL.PROVEN, weak: false };
}

function mapperInterval(ctx, id, lo, hi) {
  const node = ctx.graph.nodes.get(id);
  const mk = (l, h, extra = {}) => ({ lo: l, hi: h, label: LABEL.PROVEN, weak: false, ...extra });
  const bad = () => mk(-Infinity, Infinity, { label: LABEL.NOT_GUARANTEED, weak: true });
  if (!node || !(lo <= hi)) return bad();
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return mk(-Infinity, Infinity, { weak: true });
  const p = node.params || {};
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const sub = (port, l, h) => { const e = ctx.graph.getIncomingEdge(id, port); return e ? mapperInterval(ctx, e.fromNode, l, h) : mk(l, h); };
  const join = (r, ...parts) => ({ ...r, label: parts.reduce((a, q) => worse(a, q.label), r.label), weak: r.weak || parts.some(q => q.weak) });
  const monotone = (f) => { const x = f(lo), y = f(hi); return (Number.isNaN(x) || Number.isNaN(y)) ? bad() : mk(Math.min(x, y), Math.max(x, y), { weak: true }); };

  switch (node.type) {
    case 'identityMapper': return mk(lo, hi);

    case 'polynomialMapper': {
      const c = [p.c0, p.c1, p.c2, p.c3], band = p.band ?? 1.0;
      if (!c.every(num) || !num(band)) return bad();
      const b = Math.max(band, 1e-4);
      const M0 = Math.abs(c[0]) + Math.abs(c[1] - 1) * b + Math.abs(c[2]) * b * b + Math.abs(c[3]) * b * b * b;
      const M1 = Math.abs(c[1] - 1) + 2 * Math.abs(c[2]) * b + 3 * Math.abs(c[3]) * b * b;
      return windowedInterval(createPolynomialMapping(c, band), 1 + 1.5 * M0 / b + M1, b, lo, hi);
    }
    case 'sinusoidalMapper': {
      const { a, b, c, e } = p, band = p.band ?? 1.0;
      if (![a, b, e].every(num) || !num(band)) return bad();
      const phase = p.animated === 'yes' ? (c ?? 0) + Math.sin(ctx.ev._time * (p.speed ?? 0.8)) * Math.PI : (c ?? 0);
      const bw = Math.max(band, 1e-4);
      return windowedInterval(createSinusoidalMapping(a, b, phase, e, band), 1 + 1.5 * (Math.abs(a) + Math.abs(e)) / bw + Math.abs(a * b), bw, lo, hi);
    }
    case 'exponentialMapper': {
      const { a, b, c } = p;
      if (![a, b, c].every(num)) return bad();
      return monotone((d) => a * Math.exp(b * d) + c);
    }
    case 'logarithmicMapper': {
      const { a, b, c, e } = p;
      if (![a, b, c, e].every(num) || !(b > 0)) return bad();
      const dT = -c / b, f = (d) => a * Math.log(b * d + c) + e;
      if (hi <= dT) return mk(e, e, { weak: true });                       // the argument is not positive: the mapper returns e
      if (lo > dT) return monotone(f);
      const y = f(hi);                                                      // straddles the threshold
      if (a > 0) return mk(-Infinity, Math.max(e, y), { weak: true });
      if (a < 0) return mk(Math.min(e, y), Infinity, { weak: true });
      return mk(e, e, { weak: true });
    }
    case 'powerMapper': {
      const { a, b, c } = p;
      if (![a, b, c].every(num) || !(b > 0)) return bad();
      return monotone((d) => (d < 0 ? -1 : 1) * a * Math.pow(Math.abs(d), b) + c);
    }
    case 'periodicMapper': {
      const period = p.period;
      if (!(period > 0)) return bad();
      const bi = sub('base', -period, period);                              // d % period always lies in (-period, period)
      return join(mk(bi.lo, bi.hi, { weak: true }), bi);
    }
    case 'temporalMapper': {
      const { frequency, amplitude } = p;
      if (!num(frequency) || !num(amplitude)) return bad();
      const bi = sub('base', lo, hi);
      const k = 1 + Math.sin(ctx.time * frequency * 2 * Math.PI) * amplitude;
      const s = scaleI(bi, k);
      return join(mk(s.lo, s.hi, { weak: true }), bi);
    }
    case 'recursiveMapper': {
      const { iterations, strength } = p;
      if (!num(iterations) || !num(strength)) return bad();
      let r = mk(lo, hi), parts = [];
      for (let i = 0; i < iterations; i++) {
        if (!finiteIv(r)) break;
        const bi = sub('base', r.lo, r.hi);
        parts.push(bi);
        const n = addI(scaleI(bi, strength), scaleI(r, 1 - strength));
        r = mk(n.lo, n.hi, { weak: true });
      }
      return join(r, ...parts);
    }
    case 'blendedMapper': {
      const beta = p.blendFactor;
      if (!num(beta)) return bad();
      const A = sub('mapperA', lo, hi), B = sub('mapperB', lo, hi);
      const n = addI(scaleI(A, 1 - beta), scaleI(B, beta));
      return join(mk(n.lo, n.hi, { weak: true }), A, B);
    }
    case 'compositeMapper': {
      const A = sub('mapperA', lo, hi), B = sub('mapperB', lo, hi);
      if (![A.lo, A.hi, B.lo, B.hi].every(Number.isFinite)) return join(mk(-Infinity, Infinity, { weak: true }), A, B);
      let r;
      switch (p.combiner) {
        case 'subtract': r = [A.lo - B.hi, A.hi - B.lo]; break;
        case 'multiply': { const v = [A.lo * B.lo, A.lo * B.hi, A.hi * B.lo, A.hi * B.hi]; r = [Math.min(...v), Math.max(...v)]; break; }
        case 'divide':
          if (B.lo <= 0 && B.hi >= 0) r = [-Infinity, Infinity];
          else { const v = [A.lo / B.lo, A.lo / B.hi, A.hi / B.lo, A.hi / B.hi]; r = [Math.min(...v), Math.max(...v)]; }
          break;
        case 'min': r = [Math.min(A.lo, B.lo), Math.min(A.hi, B.hi)]; break;
        case 'max': r = [Math.max(A.lo, B.lo), Math.max(A.hi, B.hi)]; break;
        default: r = [A.lo + B.lo, A.hi + B.hi];                           // 'add', also the evaluator's fallback
      }
      return join(mk(r[0], r[1], { weak: true }), A, B);
    }
    default: return bad();
  }
}

function mapperBound(ctx, mapperNodeId, res) {
  if (!finiteIv(res)) return { lo: -Infinity, hi: Infinity, label: res.label };
  const m = mapperInterval(ctx, mapperNodeId, res.lo, res.hi);
  if (m.weak && !ctx.noted.has(mapperNodeId)) {
    ctx.noted.add(mapperNodeId);
    ctx.notes.push({ node: mapperNodeId, note: 'this mapper changes the field far from the surface, not only near it, so the search cannot skip the empty space around it' });
  }
  return { lo: m.lo, hi: m.hi, label: worse(res.label, m.label) };
}

// ═════════════════════════════════════════════════════════════════════════════
// Blends
// ═════════════════════════════════════════════════════════════════════════════

/** The R-functions never decrease when an input increases (for smoothness 0 or >= 1), so the answer is exact. */
function rBound(op, a, b, smooth) {
  const label = worse(a.label, b.label);
  if (!finiteIv(a) || !finiteIv(b)) return FULL(label);
  const pp = smooth === undefined ? 8 : smooth;
  if (typeof pp === 'number' && pp > 0 && pp < 1) return FULL(LABEL.NOT_GUARANTEED);       // not monotone: nothing can be said
  let lo, hi;
  if (op === 'union') { lo = weightedRUnion(a.lo, b.lo, smooth); hi = weightedRUnion(a.hi, b.hi, smooth); }
  else if (op === 'intersection') { lo = weightedRIntersection(a.lo, b.lo, smooth); hi = weightedRIntersection(a.hi, b.hi, smooth); }
  else { lo = weightedRDifference(a.lo, b.hi, smooth); hi = weightedRDifference(a.hi, b.lo, smooth); }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return FULL(LABEL.NOT_GUARANTEED);
  return { lo, hi, label };
}

// ═════════════════════════════════════════════════════════════════════════════
// Copies (tiling and repeat): which lattice translations can a ball touch?
// ═════════════════════════════════════════════════════════════════════════════

function tilingTranslations(p, c, r, cap = 4096) {
  const finite = p.extent === 'finite';
  const px = p.periodX, py = p.periodY, pz = p.periodZ ?? 3;
  const ox = p.offsetX ?? 0, oy = p.offsetY ?? 0;
  if (!(px > 0) || !(py > 0) || !(pz > 0)) return null;
  const hx = Math.floor((p.countX ?? 3) / 2), hy = Math.floor((p.countY ?? 3) / 2), hz = Math.floor((p.countZ ?? 1) / 2);
  const E = 1e-9;
  const rng = (center, rad, period, h) => {
    let a = Math.floor((center - rad) / period + 0.5 - E), b = Math.floor((center + rad) / period + 0.5 + E);
    if (finite) { a = Math.max(-h, Math.min(h, a)); b = Math.max(-h, Math.min(h, b)); }
    return [a, b];
  };
  const size = ([a, b]) => b - a + 1;
  const zs = [];
  if (finite) { const [a, b] = rng(c.z || 0, r, pz, hz); if (size([a, b]) > cap) return null; for (let i = a; i <= b; i++) zs.push(i * pz); } else zs.push(0);
  const x0 = c.x - ox, y0 = c.y - oy, xy = [];

  if (p.lattice === 'hexagonal' || p.lattice === 'triangular') {
    const pp = px / (p.lattice === 'triangular' ? Math.sqrt(3) : 1);
    const a1x = pp, a2x = pp * 0.5, a2y = pp * Math.sqrt(3) / 2, det = a1x * a2y;
    const ux = a2y / det, uy = -a2x / det, vy = a1x / det;
    const U = rng(ux * x0 + uy * y0, r * (Math.abs(ux) + Math.abs(uy)), 1, hx), V = rng(vy * y0, r * Math.abs(vy), 1, hy);
    if (size(U) * size(V) * zs.length > cap) return null;
    for (let ru = U[0]; ru <= U[1]; ru++) for (let rv = V[0]; rv <= V[1]; rv++) xy.push([ox + ru * a1x + rv * a2x, oy + rv * a2y]);
  } else if (p.lattice === 'brick') {
    const Y = rng(y0, r, py, hy);
    if (size(Y) * 2 * (Math.ceil(2 * r / px) + 3) * zs.length > cap) return null;
    for (let row = Y[0]; row <= Y[1]; row++) {
      if (finite) {
        const xOff = ((row % 2) + 2) % 2 === 0 ? 0 : px / 2;               // finite fold: x - ix*px - xOff
        const X = rng(x0 + xOff, r, px, hx);
        for (let ix = X[0]; ix <= X[1]; ix++) xy.push([ox + ix * px + xOff, oy + row * py]);
      } else {
        for (const xOff of [0, px / 2]) {                                   // infinite fold: x + xOff - px*k (both half-rows are possible)
          const K = rng(x0 + xOff, r, px, hx);
          for (let k = K[0]; k <= K[1]; k++) xy.push([ox + px * k - xOff, oy + py * row]);
        }
      }
    }
  } else {
    const X = rng(x0, r, px, hx), Y = rng(y0, r, py, hy);
    if (size(X) * size(Y) * zs.length > cap) return null;
    for (let ix = X[0]; ix <= X[1]; ix++) for (let iy = Y[0]; iy <= Y[1]; iy++) xy.push([ox + ix * px, oy + iy * py]);
  }
  if (xy.length * zs.length > cap) return null;
  const out = [];
  for (const [tx, ty] of xy) for (const tz of zs) out.push([tx, ty, tz]);
  return out;
}

function repeatTranslations(p, c, r, cap = 4096) {
  const E = 1e-9;
  const axis = (center, rad, s, cnt) => {
    const h = Math.floor(Math.round(cnt) / 2);
    const a = Math.max(-h, Math.min(h, Math.floor((center - rad) / s + 0.5 - E)));
    const b = Math.max(-h, Math.min(h, Math.floor((center + rad) / s + 0.5 + E)));
    const out = []; for (let i = a; i <= b; i++) out.push(i * s); return out;
  };
  const sX = p.spacingX ?? 3, sY = p.spacingY ?? 3, sZ = p.spacingZ ?? 3;
  if (!(sX > 0) || !(sY > 0) || !(sZ > 0)) return null;
  const X = axis(c.x, r, sX, p.countX ?? 3), Y = axis(c.y, r, sY, p.countY ?? 3), Z = axis(c.z || 0, r, sZ, p.countZ ?? 1);
  if (X.length * Y.length * Z.length > cap) return null;
  const out = [];
  for (const x of X) for (const y of Y) for (const z of Z) out.push([x, y, z]);
  return out;
}

// ═════════════════════════════════════════════════════════════════════════════
// One block's own rule
// ═════════════════════════════════════════════════════════════════════════════

const LEAF_TYPES = new Set(['lineSegment', 'triangle', 'arc', 'circle', 'polytope', 'regularPolygon',
  'sphere', 'box', 'cylinder', 'capsule', 'torus', 'cone', 'plane', 'importedGeometry']);
const FLAT_TYPES = new Set(['lineSegment', 'triangle', 'arc', 'circle', 'polytope', 'regularPolygon']);
const CURVE_TYPES = new Set(['lineSegment', 'triangle', 'arc']);

function coreFn(ctx, node) {
  const r = ctx.ev._evaluateNode(node);
  const f = r && (r.result || r.sdf);
  if (typeof f !== 'function') throw new Error(`block ${node.id} (${node.type}) has no distance field`);
  return (pt) => f(pt, [], ctx.time);
}

function estimatedCore(ctx, node, why, opts = {}) {
  const fn = opts.fn || coreFn(ctx, node);
  const m = measureSlope(fn, opts.sampler || ctx.sample, { samples: 1200, seed: ctx.seed + 7919 * ctx.cache.size, diag: ctx.diag });   // not the block's number: those change every build and would make the same scene give different estimates
  const L = Math.max(1, 1.5 * m.max);
  return {
    id: node.id, type: node.type, label: LABEL.ESTIMATED, L,
    notes: [`${why}: speed limit estimated at ${L.toFixed(2)} (largest slope seen ${m.max.toFixed(2)} in ${m.used} samples, times a safety margin of 1.5). This is not a proof.`],
    bound: (ball) => leafBound(fn, ball, L, ctx.time, LABEL.ESTIMATED),
  };
}

function coreOracle(ctx, node) {
  const { graph, ev } = ctx;
  const p = node.params || {};
  const inp = (port) => { const e = graph.getIncomingEdge(node.id, port); return e ? buildOracle(ctx, e.fromNode) : null; };
  const make = (label, bound, extra = {}) => ({ id: node.id, type: node.type, label, bound, notes: [], ...extra });
  const empty = (why) => make(LABEL.PROVEN, () => ({ lo: Infinity, hi: Infinity, label: LABEL.PROVEN }), { notes: [why] });
  const unknown = (why) => make(LABEL.NOT_GUARANTEED, () => FULL(LABEL.NOT_GUARANTEED), { notes: [why] });

  if (LEAF_TYPES.has(node.type)) {
    const fn = ev._evaluateNode(node).sdf;
    // Each shape's speed limit, read from its own primitive code. Most are exact distances (limit 1).
    let L = 1;
    if (node.type === 'plane') L = Math.max(1, Math.hypot(p.nx || 0, p.ny || 0, p.nz || 0));
    else if (node.type === 'cone') {          // the cone formula differs a little from the textbook one, so use a safe bound
      const k = Math.abs(p.radius ?? 1) / (Math.abs(p.height ?? 2) || 1e-9);
      L = (k + Math.sqrt(k * k + 4)) / 2;
    } else if (node.type === 'triangle') L = 1 + 0.1 * Math.max(0, p.cornerRounding || 0);   // its rounding scales the distance by up to 1 + 0.1 x rounding
    const o = make(LABEL.PROVEN, (ball) => leafBound(fn, ball, L, ctx.time), { L });
    if (FLAT_TYPES.has(node.type)) o.notes.push('flat (2D) shape: in 3D it continues through every depth, so an STL export cuts it to the export region');
    if (CURVE_TYPES.has(node.type) && !(node.type === 'triangle' && (p.cornerRounding || 0) > 0)) {
      o.notes.push('curve with no thickness: its value is never negative, so an STL export finds nothing unless something thickens it (a boundary offset, a rounding, or a blend with an offset)');
    }
    if (node.type === 'cylinder' && p.capped === 'no') o.notes.push('an uncapped cylinder is infinite along its axis (a solid column, not a hollow pipe); an STL export cuts it to the export region');
    if (node.type === 'plane') o.notes.push('a plane is an infinite half-space; an STL export cuts it to the export region');
    if (node.type === 'importedGeometry') {
      if (node._assetMissing) o.notes.push('the imported mesh is not loaded, so this block is empty space');
      else {
        const a = getImportedAsset(p.assetId);
        o.notes.push('distance to the mesh is exact; inside/outside comes from a ray-parity test, which is reliable on closed meshes' +
          (a && a.geometry.source.topologyPolicy === 'tolerant' ? ' (this mesh was imported with the tolerant policy: check its import report)' : ''));
      }
    }
    return o;
  }

  switch (node.type) {
    case 'rUnion': case 'rIntersection': case 'rDifference': case 'rBlend': case 'schurBlend': case 'morphBlend': {
      const A = inp('sdfA'), B = inp('sdfB');
      if (!A || !B) return (node.type === 'rBlend' || node.type === 'morphBlend')
        ? empty('an input is missing, so this block is empty space') : unknown('an input is missing, so this block cannot be evaluated');
      const maskFrom = p.maskFrom ?? 'none';
      const gate = maskFrom === 'sdfB' ? ev._resolveMaskForPort(node, 'sdfB') : maskFrom === 'sdfA' ? ev._resolveMaskForPort(node, 'sdfA') : null;
      const useMask = maskHasContent(gate);
      const op = node.type === 'rUnion' ? 'union' : node.type === 'rIntersection' ? 'intersection'
               : node.type === 'rDifference' ? 'difference' : (p.operation ?? 'union');
      let label = worse(A.label, B.label);
      if (node.type !== 'morphBlend' && typeof p.smoothness === 'number' && p.smoothness > 0 && p.smoothness < 1) label = LABEL.NOT_GUARANTEED;
      let t = p.t ?? 0.5;
      if (node.type === 'morphBlend' && p.animated === 'yes') t = (Math.sin(ev._time * (p.speed ?? 0.8) + (p.morphPhaseOffset ?? 0)) + 1) / 2;
      const iso = p.isoOffset ?? 0.15;
      const typeOf = (port) => { const e = graph.getIncomingEdge(node.id, port); const n = e && graph.nodes.get(e.fromNode); return n ? n.type : null; };
      const REGION = new Set(['circle', 'regularPolygon', 'polytope', 'ellipse']);
      const aReg = REGION.has(typeOf('sdfA')), bReg = REGION.has(typeOf('sdfB'));
      const bound = (ball) => {
        const a = A.bound(ball), b = B.bound(ball);
        let r;
        if (node.type === 'morphBlend') r = addI(scaleI(a, 1 - t), scaleI(b, t));
        else if (node.type === 'schurBlend') {
          r = rBound(op, shiftI(a, aReg ? 0 : -iso), shiftI(b, bReg ? 0 : -iso), p.smoothness);
          if (aReg && bReg) r = shiftI(r, -iso);
        } else r = rBound(op, a, b, p.smoothness);
        if (!useMask) return r;
        return hullI(maskFrom === 'sdfB' ? b : a, r);                       // the paint weight is between 0 and 1
      };
      return make(label, bound, { notes: label === LABEL.NOT_GUARANTEED && node.type !== 'morphBlend' ? ['smoothness between 0 and 1 makes the blend non-monotone: nothing can be said'] : [] });
    }

    case 'tilingNode': {
      const A = inp('sdf');
      if (!A) return empty('nothing is connected to the tiling block');
      const e = graph.getIncomingEdge(node.id, 'sdf'), baseNode = graph.nodes.get(e.fromNode);
      const isCurve = !!baseNode && ['lineSegment', 'triangle', 'arc'].includes(baseNode.type);
      const iso = p.isoOffset ?? (isCurve ? 0.15 : 0);
      return make(A.label, (ball) => {
        const ts = tilingTranslations(p, ball.c, ball.r);
        if (!ts) return FULL(A.label);                                      // too many copies at once: valid but says nothing
        let res = null;
        for (const t of ts) {
          const b = A.bound({ c: { x: ball.c.x - t[0], y: ball.c.y - t[1], z: (ball.c.z || 0) - t[2] }, r: ball.r });
          res = res ? hullI(res, b) : b;
        }
        return shiftI(res, -iso);
      }, { notes: ['tiling: the base shape is checked against every tile copy a ball can touch; an infinite tiling is cut to the export region'] });
    }

    case 'repeatNode': {
      const A = inp('sdf');
      if (!A) return empty('nothing is connected to the repeat block');
      return make(A.label, (ball) => {
        const ts = repeatTranslations(p, ball.c, ball.r);
        if (!ts) return FULL(A.label);
        let res = null;
        for (const t of ts) {
          const b = A.bound({ c: { x: ball.c.x - t[0], y: ball.c.y - t[1], z: (ball.c.z || 0) - t[2] }, r: ball.r });
          res = res ? hullI(res, b) : b;
        }
        return res;
      });
    }

    case 'transform3DNode': {
      const A = inp('sdf');
      if (!A) return empty('nothing is connected to this block');
      const tf = { posX: p.posX ?? 0, posY: p.posY ?? 0, posZ: p.posZ ?? 0, rotateX: p.rotateX ?? 0, rotateY: p.rotateY ?? 0, rotateZ: p.rotateZ ?? 0 };
      return make(A.label, (ball) => A.bound({ c: applyInverseTransform3D(ball.c, tf), r: ball.r }));
    }

    case 'twistNode': {
      const A = inp('sdf');
      if (!A) return empty('nothing is connected to the twist block');
      const k = p.strength ?? 1.0;
      return make(A.label, (ball) => {
        const { c, r } = ball, z = c.z || 0;
        const s = Math.abs(k) * (Math.hypot(c.x, z) + r);                    // the farthest any point of the ball is from the axis, times the strength
        const stretch = (s + Math.sqrt(s * s + 4)) / 2;                      // largest stretch of the twist map (exact singular value)
        const ang = (c.y || 0) * k, cs = Math.cos(ang), sn = Math.sin(ang);
        return A.bound({ c: { x: cs * c.x - sn * z, y: c.y || 0, z: sn * c.x + cs * z }, r: r * stretch });
      }, { notes: ['twist: a ball far from the axis is stretched more, so the search must use smaller balls there'] });
    }

    case 'bendNode': {
      const A = inp('sdf');
      if (!A) return empty('nothing is connected to the bend block');
      const k = p.strength ?? 0.5;
      return make(A.label, (ball) => {
        const { c, r } = ball, y = c.y || 0;
        const stretch = 1 + Math.abs(k) * (Math.hypot(c.x, y) + r);
        const ang = c.x * k, cs = Math.cos(ang), sn = Math.sin(ang);
        return A.bound({ c: { x: cs * c.x - sn * y, y: sn * c.x + cs * y, z: c.z || 0 }, r: r * stretch });
      });
    }

    case 'noiseDisplaceNode': {
      const A = inp('sdf');
      if (!A) return empty('nothing is connected to the noise block');
      const amp = p.amplitude ?? 0.3;
      return make(A.label, (ball) => {
        const b = A.bound(ball);
        return fixNaN({ lo: b.lo - amp, hi: b.hi + amp, label: b.label });   // the noise adds between -amplitude and +amplitude
      }, { notes: ['noise: detail finer than the thinnest-feature setting may be smoothed in the export'] });
    }

    case 'embedNode': {
      const H = inp('hostSdf');
      if (!H) return empty('no host shape is connected');
      const hostEdge = graph.getIncomingEdge(node.id, 'hostSdf');
      const hostNode = graph.nodes.get(hostEdge.fromNode);
      const guestEdges = graph.getAllIncomingEdges(node.id, 'guestSdf');
      const fn = coreFn(ctx, node);
      const proven = embedProof(ctx, node, H, hostNode, guestEdges, make);
      if (proven) return proven;
      const hostFn = ev._resolveSDF(node, 'hostSdf');
      let mode = 'all', boxes = null, reject = 0;
      if (guestEdges.length === 0) {
        const mask = p.regionId > 0 ? (hostNode.regions?.find(r => r.id === p.regionId) ?? null) : hostNode.mask;
        if (!(maskHasContent(mask) && mask.mode !== 'curvatureFlood')) {
          return make(H.label, H.bound, { notes: ['no decoration and no painted stroke: this block equals its host shape'] });
        }
        mode = 'shell';
        reject = Math.max(p.width ?? 0.06, 1e-4) + Math.max(p.depth ?? 0.08, 1e-4);
      } else if (hostNode.type !== 'tilingNode') {
        const tree = ev._evaluateNode(node).result._hsegTree;
        const found = tree ? tree.children.map(ch => (typeof ch.region.bounds === 'function' ? ch.region.bounds() : null)) : null;
        if (found && found.length && found.every(b => b && Object.values(b).every(Number.isFinite))) { mode = 'boxes'; boxes = found; }
      }
      let sampler = ctx.sample;
      if (mode === 'boxes') sampler = (rng) => { const b = boxes[Math.floor(rng() * boxes.length) % boxes.length]; return { x: b.minX + rng() * (b.maxX - b.minX), y: b.minY + rng() * (b.maxY - b.minY), z: b.minZ + rng() * (b.maxZ - b.minZ) }; };
      if (mode === 'shell') sampler = (rng) => { for (let i = 0; i < 30; i++) { const q = ctx.sample(rng); if (Math.abs(hostFn(q, [], ctx.time)) < reject) return q; } return null; };
      const est = estimatedCore(ctx, node, mode === 'boxes' ? 'inside the decoration regions' : mode === 'shell' ? 'near the painted stroke' : 'everywhere (the region of this decoration cannot be bounded)', { fn, sampler });
      est.label = LABEL.ESTIMATED;
      est.localization = boxes;
      est.bound = (ball) => {
        const hb = H.bound(ball);
        if (mode === 'boxes' && !boxes.some(b => distToBox(ball.c, b) <= ball.r)) return hb;          // outside every region the field IS the host
        if (mode === 'shell' && finiteIv(hb) && (hb.lo >= reject || hb.hi <= -reject)) return hb;      // too far from the host surface to be touched
        const e = leafBound(fn, ball, est.L, ctx.time, LABEL.ESTIMATED);
        return { ...e, label: worse(e.label, hb.label) };
      };
      return est;
    }

    default:
      return estimatedCore(ctx, node, `no rule for "${node.type}" yet`);
  }
}

function wrapNode(core, node, ctx) {
  const t = node.transform;
  const identity = isIdentityTransform(t);
  const mapperEdge = ctx.graph.getIncomingEdge(node.id, 'mapper');
  const hasMapper = !!ctx.ev._resolveMapper(node, 'mapper');
  const hasMask = hasMapper && maskHasContent(node.mask);
  if (identity && !hasMapper) return core;
  const scale = identity ? 1 : (t.scale ?? 1);
  const safe = identity ? 1 : (Math.abs(scale) > 1e-9 ? Math.abs(scale) : 1e-9);
  const mapperLabel = hasMapper ? mapperInterval(ctx, mapperEdge.fromNode, -1, 1).label : LABEL.PROVEN;
  return {
    ...core, label: worse(core.label, mapperLabel),
    bound(ball) {
      const q = identity ? ball.c : applyInverseTransform3D(ball.c, t);
      let res = core.bound({ c: q, r: identity ? ball.r : ball.r / safe });
      if (hasMapper) { const m = mapperBound(ctx, mapperEdge.fromNode, res); res = hasMask ? hullI(res, m) : m; }
      return identity ? res : scaleI(res, scale);
    },
  };
}

function buildOracle(ctx, id) {
  if (ctx.cache.has(id)) return ctx.cache.get(id);
  if (ctx.visiting.has(id)) throw new Error(`block ${id} depends on its own output`);
  ctx.visiting.add(id);
  try {
    const node = ctx.graph.nodes.get(id);
    if (!node) throw new Error(`block ${id} does not exist`);
    let o;
    try {
      const frozen = ctx.ev._tryFrozenMacro ? ctx.ev._tryFrozenMacro(node) : null;
      if (frozen) {
        const f = frozen.result;
        o = estimatedCore(ctx, node, 'frozen part (its baked grid replaces the block)', { fn: (pt) => f(pt, [], ctx.time) });
      } else {
        o = wrapNode(coreOracle(ctx, node), node, ctx);
      }
    } catch (e) {
      o = { id, type: node.type, label: LABEL.NOT_GUARANTEED, notes: [`cannot be analysed: ${e.message}`], bound: () => FULL(LABEL.NOT_GUARANTEED) };
    }
    ctx.cache.set(id, o);
    return o;
  } finally { ctx.visiting.delete(id); }
}

// ═════════════════════════════════════════════════════════════════════════════
// The whole scene
// ═════════════════════════════════════════════════════════════════════════════

/**
 * @param {NodeGraph} graph
 * @param {NodeEvaluator} evaluator   the app's own evaluator (it knows the current time)
 * @param {object} [options]  { time, region: {min:[x,y,z], max:[x,y,z]}, seed }
 * @returns {{ok, error?, time, region, label, bound(ball), nodes, notes, summary, estimatedRegions}}
 */
export function analyzeField(graph, evaluator, options = {}) {
  let out = null;
  graph.nodes.forEach((n) => { if (n.type === 'outputNode') out = n; });
  if (!out) return { ok: false, error: 'There is no Output node.' };
  const edges = graph.getAllIncomingEdges(out.id, 'sdf');
  if (!edges.length) return { ok: false, error: 'The Output node has nothing connected to it.' };

  const time = options.time ?? evaluator._time ?? 0;
  const bMin = out.params.boundsMin ?? -4, bMax = out.params.boundsMax ?? 4;
  const region = options.region
    ? { min: [...options.region.min], max: [...options.region.max], source: 'user' }
    : { min: [bMin, bMin, bMin], max: [bMax, bMax, bMax], source: 'output' };
  const ext = [0, 1, 2].map(k => region.max[k] - region.min[k]);
  const ctx = {
    graph, ev: evaluator, time, region, diag: Math.hypot(...ext), cache: new Map(), visiting: new Set(),
    noted: new Set(), notes: [], seed: options.seed ?? 1,
    sample: (rng) => ({ x: region.min[0] + rng() * ext[0], y: region.min[1] + rng() * ext[1], z: region.min[2] + rng() * ext[2] }),
  };

  let roots;
  try { roots = edges.map(e => buildOracle(ctx, e.fromNode)); } catch (e) { return { ok: false, error: e.message }; }

  const op = out.params;
  const placement = { posX: op.posX ?? 0, posY: op.posY ?? 0, posZ: op.posZ ?? 0, rotateX: op.rotateX ?? 0, rotateY: op.rotateY ?? 0, rotateZ: op.rotateZ ?? 0 };
  const placed = Object.values(placement).some(v => v !== 0);
  const bound = (ball) => {
    const b = placed ? { c: applyInverseTransform3D(ball.c, placement), r: ball.r } : ball;
    let lo = Infinity, hi = Infinity, label = LABEL.PROVEN;                  // several outputs are combined with min()
    for (const o of roots) { const r = o.bound(b); lo = Math.min(lo, r.lo); hi = Math.min(hi, r.hi); label = worse(label, r.label); }
    return { lo, hi, label };
  };

  const nodes = [...ctx.cache.values()].map(o => ({ id: o.id, type: o.type, label: o.label, L: o.L ?? null, notes: o.notes || [] }));
  const summary = { proven: 0, estimated: 0, notGuaranteed: 0 };
  let label = LABEL.PROVEN;
  nodes.forEach((n) => { summary[n.label]++; label = worse(label, n.label); });
  const notes = [...ctx.notes];
  nodes.forEach(n => n.notes.forEach(s => notes.push({ node: n.id, note: s })));
  const estimatedRegions = [];
  ctx.cache.forEach((o) => { if (o.localization && o.label !== LABEL.PROVEN) o.localization.forEach(b => estimatedRegions.push({ node: o.id, box: b })); });

  // Which blocks feeding the Output change with time? The export is a snapshot at `time`, and the report says so.
  const timeDependent = [], seen = new Set(), stack = [out.id];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const n = graph.nodes.get(id);
    if (!n) continue;
    const np = n.params || {};
    if (np.animated === 'yes' || n.type === 'timeNode' || n.type === 'oscillatorNode' || n.type === 'temporalMapper') {
      timeDependent.push({
        id, type: n.type,
        what: n.type === 'temporalMapper' ? 'its strength changes with time' : (n.type === 'timeNode' || n.type === 'oscillatorNode') ? 'it supplies a time signal' : 'it is animated',
      });
    }
    graph.edges.forEach((e) => { if (e.toNode === id) stack.push(e.fromNode); });
  }
  const rootFn = evaluator.getRootSDF();
  const field = (pt) => rootFn(pt, [], time);          // the scene's own value at a point, at the snapshot's time
  return { ok: true, time, timeDependent, region, label, bound, field, nodes, notes, summary, estimatedRegions };
}

// ═════════════════════════════════════════════════════════════════════════════
// B2: the snapshot, and the search for where the surface can be
// ═════════════════════════════════════════════════════════════════════════════

/**
 * A snapshot is a private copy of the scene with its own evaluator, pinned to one time. An export works on the snapshot,
 * so the live scene keeps animating and being edited while a long export runs, and the mesh never mixes two moments.
 * Frozen parts are not copied: the copy rebuilds them from their live construction, which is the more accurate version.
 */
export function makeSnapshot(graph, options = {}) {
  const copy = new NodeGraph();
  if (!copy.deserialize(graph.serialize())) throw new Error('makeSnapshot: could not copy the scene.');
  const evaluator = new NodeEvaluator(copy);
  const time = options.time ?? 0;
  evaluator.setTime(time);
  return { graph: copy, evaluator, time };
}

const yieldToBrowser = () => new Promise((resolve) => setTimeout(resolve, 0));

class Grow {
  constructor(Type, n = 1024) { this.a = new Type(n); this.n = 0; }
  push(v) {
    if (this.n === this.a.length) { const b = new this.a.constructor(this.a.length * 2); b.set(this.a); this.a = b; }
    this.a[this.n++] = v;
  }
  view() { return this.a.subarray(0, this.n); }
}

/**
 * Splits space into boxes, discards every box the bounds prove empty, and returns the cells (of edge thinnest/2)
 * that could not be ruled out, each tagged with how trustworthy the decisions around it were.
 * Time-sliced: the page stays responsive, it reports progress, and it can be cancelled or capped.
 *
 * @param {object} analysis   from analyzeField
 * @param {object} options    { thinnest (required), region, maxLeaves, maxCalls, maxMs, sliceMs, onProgress, shouldCancel }
 * @returns {Promise<{status, reason, h, levels, leafCount, leaves, leafLabels, label, volumeShare, calls, elapsedMs, ...}>}
 *   status: 'completed' | 'incomplete' (a cap was hit) | 'cancelled'.
 *   leaves: Int32Array of (i, j, k) triples: the cell with corner (i, j, k) of the grid that starts at region.min with spacing h.
 */
export async function searchSurface(analysis, options = {}) {
  const t0 = performance.now();
  const thinnest = options.thinnest;
  if (!(thinnest > 0)) throw new Error('searchSurface: options.thinnest must be a positive number (the thinnest feature to keep).');
  const region = options.region || analysis.region;
  const h = thinnest / 2;
  const min = region.min;
  const ext = [0, 1, 2].map(k => region.max[k] - region.min[k]);
  const maxExt = Math.max(...ext);
  let levels = 0;
  while (h * Math.pow(2, levels) < maxExt && levels < 40) levels++;
  if (levels > 17) throw new Error('searchSurface: the region is too large for this thinnest-feature setting.');
  const maxLeaves = options.maxLeaves ?? 2000000, maxCalls = options.maxCalls ?? 200000000;
  const maxMs = options.maxMs ?? 180000, sliceMs = options.sliceMs ?? 12;
const totalVol = ext[0] * ext[1] * ext[2];
  // A block is skipped only if it clears the surface by MORE than this margin. The mesh builder treats a grid point this close to the surface
  // as lying exactly on it, so a block that such a point touches must never be skipped.
  const margin = options.margin ?? 0.002 * h;
  const RANK = { proven: 0, estimated: 1, notGuaranteed: 2 }, NAMES = ['proven', 'estimated', 'notGuaranteed'];
  const CIRC = 0.8660254037844386;                        // half the diagonal of a unit cube

  const leaves = new Grow(Int32Array, 3 * 4096), leafLabels = new Grow(Uint8Array, 4096);
  const ruledOutVol = [0, 0, 0], leafVol = [0, 0, 0];

  // Two samples of the boxes that were ruled out, kept so the decisions can be spot-checked at the end:
  // a random sample, and the boxes with the smallest safety margin (the ones most likely to be wrong).
  const POOL = options.verifyBoxes ?? 2500, NEAR = options.verifyNearBoxes ?? 1500;
  const pools = [[], []], near = [[], []], nearLimit = [Infinity, Infinity], poolSeen = [0, 0], poolRng = makeRng(20240229);
  const remember = (kind, ox, oy, oz, e, lo, hi) => {
    poolSeen[kind]++;
    let entry = null;
    if (pools[kind].length < POOL) { entry = [ox + e / 2, oy + e / 2, oz + e / 2, e, lo, hi]; pools[kind].push(entry); }
    else { const j = Math.floor(poolRng() * poolSeen[kind]); if (j < POOL) { entry = [ox + e / 2, oy + e / 2, oz + e / 2, e, lo, hi]; pools[kind][j] = entry; } }
    const margin = (lo > 0 ? lo : -hi) / (e * CIRC);
    if (margin <= nearLimit[kind]) {
      near[kind].push({ margin, entry: entry || [ox + e / 2, oy + e / 2, oz + e / 2, e, lo, hi] });
      if (near[kind].length >= 2 * NEAR) { near[kind].sort((a, b) => a.margin - b.margin); near[kind].length = NEAR; nearLimit[kind] = near[kind][NEAR - 1].margin; }
    }
  };

  let calls = 0, resolvedVol = 0, status = 'completed', reason = null, iter = 0;
  let lastSlice = performance.now(), lastProgress = lastSlice;
  const stack = [levels, 0, 0, 0];                       // (level, ix, iy, iz) quadruples; a box at `level` has edge h * 2^level
  const progress = () => ({ fraction: Math.min(1, resolvedVol / totalVol), leaves: leafLabels.n, calls, elapsedMs: performance.now() - t0 });

  if (options.shouldCancel && options.shouldCancel()) { status = 'cancelled'; reason = 'cancelled by the user'; stack.length = 0; }

  while (stack.length) {
    const iz = stack.pop(), iy = stack.pop(), ix = stack.pop(), level = stack.pop();
    const e = h * Math.pow(2, level);
    const ox = min[0] + ix * e, oy = min[1] + iy * e, oz = min[2] + iz * e;
    if (ox >= region.max[0] || oy >= region.max[1] || oz >= region.max[2]) continue;         // wholly outside the region
    const vol = Math.min(e, region.max[0] - ox) * Math.min(e, region.max[1] - oy) * Math.min(e, region.max[2] - oz);
    const b = analysis.bound({ c: { x: ox + e / 2, y: oy + e / 2, z: oz + e / 2 }, r: e * CIRC });
    calls++;
    const rk = RANK[b.label];
    if (b.lo > margin || b.hi < -margin) {
      ruledOutVol[rk] += vol; resolvedVol += vol;                                           // the surface cannot be in this box
      remember(rk === 0 ? 0 : 1, ox, oy, oz, e, b.lo, b.hi);
    } else if (level === 0) {
      leaves.push(ix); leaves.push(iy); leaves.push(iz); leafLabels.push(rk);
      leafVol[rk] += vol; resolvedVol += vol;
      if (leafLabels.n > maxLeaves) { status = 'incomplete'; reason = 'the cap on undecided cells was reached'; break; }
    } else {
      for (let d = 7; d >= 0; d--) stack.push(level - 1, ix * 2 + (d & 1), iy * 2 + ((d >> 1) & 1), iz * 2 + ((d >> 2) & 1));
    }
    if ((++iter & 127) === 0) {
      const now = performance.now();
      if (now - t0 > maxMs) { status = 'incomplete'; reason = 'the time limit was reached'; break; }
      if (calls > maxCalls) { status = 'incomplete'; reason = 'the cap on bound evaluations was reached'; break; }
      if (now - lastSlice > sliceMs) {
        if (options.onProgress && now - lastProgress > 100) { options.onProgress(progress()); lastProgress = now; }
        await yieldToBrowser();
        lastSlice = performance.now();
        if (options.shouldCancel && options.shouldCancel()) { status = 'cancelled'; reason = 'cancelled by the user'; break; }
      }
    }
  }
  if (options.onProgress) options.onProgress({ ...progress(), fraction: status === 'completed' ? 1 : progress().fraction });

  // ── Spot-check: are the "ruled out" decisions true? Sample points inside ruled-out boxes and ask the real field. ──
  // This is evidence, not proof: it catches a rule that is systematically wrong (or slightly too optimistic), not a rare, tiny error.
  const verification = { proven: { boxes: 0, points: 0, violations: 0 }, estimated: { boxes: 0, points: 0, violations: 0 }, examples: [] };
  {
    const vrng = makeRng(777);
    const test = (name, box, corners) => {
      const [cx, cy, cz, e, lo, hi] = box, r = e * CIRC, v = verification[name];
      v.boxes++;
      const offsets = [[0, 0, 0]];
      if (corners) for (let d = 0; d < 8; d++) offsets.push([(d & 1 ? 0.5 : -0.5) * e, (d & 2 ? 0.5 : -0.5) * e, (d & 4 ? 0.5 : -0.5) * e]);
      for (let s = 0; s < 6; s++) {
        const dx = vrng() * 2 - 1, dy = vrng() * 2 - 1, dz = vrng() * 2 - 1, l = Math.hypot(dx, dy, dz) || 1, rad = r * Math.cbrt(vrng());
        offsets.push([dx / l * rad, dy / l * rad, dz / l * rad]);
      }
      for (const [ox, oy, oz] of offsets) {
        const p = { x: cx + ox, y: cy + oy, z: cz + oz };
        const val = analysis.field(p);
        v.points++;
        if (Number.isNaN(val)) continue;
        if ((lo > 0 && val <= 0) || (hi < 0 && val >= 0)) {
          v.violations++;
          if (verification.examples.length < 5) verification.examples.push({ kind: name, point: p, value: val, claimedLow: lo, claimedHigh: hi });
        }
      }
    };
    ['proven', 'estimated'].forEach((name, kind) => {
      pools[kind].forEach(box => test(name, box, false));
      near[kind].sort((a, b) => a.margin - b.margin);
      near[kind].slice(0, NEAR).forEach(item => test(name, item.entry, true));
    });
    if (verification.proven.violations > 0 && status !== 'cancelled') {
      status = 'incomplete';
      const msg = 'a PROVEN decision was contradicted by a spot check (this is a bug: the export may be missing parts)';
      reason = reason ? `${reason}; ${msg}` : msg;
    }
  }

  let worst = 0;
  for (let k = 0; k < 3; k++) if (ruledOutVol[k] > 0 || leafVol[k] > 0) worst = Math.max(worst, k);
  if (verification.estimated.violations > 0) worst = 2;       // an estimate was contradicted: nothing can be promised
  const share = (v) => ({ proven: v[0] / totalVol, estimated: v[1] / totalVol, notGuaranteed: v[2] / totalVol });
  return {
    status, reason, h, thinnest, margin, levels, rootEdge: h * Math.pow(2, levels),
    region: { min: [...min], max: [...region.max] },
    leafCount: leafLabels.n, leaves: leaves.view(), leafLabels: leafLabels.view(),
    label: NAMES[worst],
    volumeShare: { ruledOut: share(ruledOutVol), undecided: share(leafVol), unexplored: Math.max(0, totalVol - resolvedVol) / totalVol },
    verification,
    calls, elapsedMs: performance.now() - t0,
  };
}

/** Which undecided cells really have a surface in them (the corners are not all on the same side)? */
export function surfaceCellsOf(analysis, search) {
  const { leaves, h, region } = search, min = region.min, M = Math.pow(2, search.levels) + 4;
  const cache = new Map();
  const val = (i, j, k) => {
    const key = (i + 1) + (j + 1) * M + (k + 1) * M * M;
    let v = cache.get(key);
    if (v === undefined) { v = analysis.field({ x: min[0] + i * h, y: min[1] + j * h, z: min[2] + k * h }); cache.set(key, v); }
    return v;
  };
  const out = [];
  for (let n = 0; n < search.leafCount; n++) {
    const i = leaves[3 * n], j = leaves[3 * n + 1], k = leaves[3 * n + 2];
    let neg = 0;
    for (let d = 0; d < 8; d++) if (val(i + (d & 1), j + ((d >> 1) & 1), k + ((d >> 2) & 1)) < 0) neg++;
    if (neg > 0 && neg < 8) out.push(n);
  }
  return { surfaceLeaves: out, vertexEvaluations: cache.size };
}

/**
 * Pre-flight estimate. Runs the search at the real setting if that is cheap, otherwise at a coarser one and scales
 * the result (a surface has about 1 / size^2 cells). A rough guide, not a promise.
 */
export async function estimateExport(analysis, options = {}) {
  const thinnest = options.thinnest, cap = options.triangleCap ?? 5000000;
  if (!(thinnest > 0)) throw new Error('estimateExport: options.thinnest must be a positive number.');
  let factor = 1, probe = null, tSearch = 0;
  for (; factor <= 1024; factor *= 2) {
    const t0 = performance.now();
    probe = await searchSurface(analysis, { thinnest: thinnest * factor, region: options.region, maxLeaves: 60000, maxMs: 6000, sliceMs: options.sliceMs, shouldCancel: options.shouldCancel });
    tSearch = performance.now() - t0;
    if (probe.status === 'cancelled') return { ok: false, cancelled: true };
    if (probe.status === 'completed') break;
  }
  if (!probe || probe.status !== 'completed') return { ok: false, reason: 'the scene is too large or too slow to estimate' };
  const t1 = performance.now();
  const surf = surfaceCellsOf(analysis, probe);
  const tEval = (performance.now() - t1) / Math.max(1, surf.vertexEvaluations);
  const tBound = tSearch / Math.max(1, probe.calls);
  // A small real build at the probe's resolution tells how many triangles and evaluations one surface cell costs.
  let trianglesPerCell = options.trianglesPerSurfaceCell ?? 7, evalsPerCell = 10;
  if (surf.surfaceLeaves.length > 0 && probe.leafCount <= 60000) {
    const sample = await buildMesh(analysis, probe, { maxMs: 8000, shouldCancel: options.shouldCancel });
    if (sample.status === 'completed' && sample.mesh.triangleCount > 0) {
      trianglesPerCell = sample.mesh.triangleCount / surf.surfaceLeaves.length;
      evalsPerCell = (sample.stats.latticeEvaluations + sample.stats.snapEvaluations) / surf.surfaceLeaves.length;
    }
  }
  const scale = factor * factor;
  const surfaceCells = surf.surfaceLeaves.length * scale;
  const triangles = surfaceCells * trianglesPerCell;
  const seconds = (probe.calls * scale * tBound + surfaceCells * evalsPerCell * tEval) / 1000;
  // A coarse probe cannot see thin walls and small details, which add cells at the real setting: so the estimate is a range.
  const trianglesHigh = triangles * (factor > 1 ? 1.6 : 1.05), secondsHigh = seconds * (factor > 1 ? 1.4 : 1.1);
  const fitsCap = trianglesHigh <= cap;
  return {
    ok: true, thinnest, probeFactor: factor, surfaceCells, trianglesPerCell, evalsPerCell,
    triangles, trianglesHigh, seconds, secondsHigh, memoryMB: trianglesHigh * 100 / 1e6, cap, fitsCap,
    suggestedThinnest: fitsCap ? null : thinnest * Math.sqrt(trianglesHigh / cap) * 1.15,
    note: factor > 1 ? `built from a coarser probe (${factor}x coarser); thin features it cannot see could add more` : 'built from the real setting',
  };
}

/**
 * Where might a feature thinner than the grid be hiding? Looks at the undecided cells only:
 *   hidden    the corners are all on one side but the centre is on the other: something the grid corners will miss
 *   isolated  nothing sees a surface here, and no neighbouring cell shows one either
 * A thin fin right next to a wall is NOT caught (its cells touch the wall's surface cells).
 */
export function findSuspicious(analysis, search, options = {}) {
  const limit = options.maxLeaves ?? 400000;
  if (search.leafCount > limit) return { skipped: true, reason: `more than ${limit} undecided cells: checking them all would be slow`, cells: 0, spots: [] };
  const { leaves, h, region } = search, min = region.min, M = Math.pow(2, search.levels) + 4;
  const key = (i, j, k) => (i + 1) + (j + 1) * M + (k + 1) * M * M;
  const cache = new Map();
  const val = (i, j, k) => {
    const kk = key(i, j, k);
    let v = cache.get(kk);
    if (v === undefined) { v = analysis.field({ x: min[0] + i * h, y: min[1] + j * h, z: min[2] + k * h }); cache.set(kk, v); }
    return v;
  };
  const surface = new Set(), quiet = [], flagged = [];
  for (let n = 0; n < search.leafCount; n++) {
    const i = leaves[3 * n], j = leaves[3 * n + 1], k = leaves[3 * n + 2];
    let neg = 0, minAbs = Infinity;
    for (let d = 0; d < 8; d++) {
      const v = val(i + (d & 1), j + ((d >> 1) & 1), k + ((d >> 2) & 1));
      if (v < 0) neg++;
      minAbs = Math.min(minAbs, Math.abs(v));
    }
    if (neg > 0 && neg < 8) { surface.add(key(i, j, k)); continue; }
    const vc = analysis.field({ x: min[0] + (i + 0.5) * h, y: min[1] + (j + 0.5) * h, z: min[2] + (k + 0.5) * h });
    if ((vc < 0) !== (neg === 8)) flagged.push({ i, j, k, kind: 'hidden' });
    else if (Math.min(minAbs, Math.abs(vc)) <= 0.75 * h) quiet.push([i, j, k]);   // far from any surface, a hidden feature is not plausible: the bounds were just loose
  }
  const hidden = flagged.length;
  for (const [i, j, k] of quiet) {
    let near = false;
    for (let di = -1; di <= 1 && !near; di++) for (let dj = -1; dj <= 1 && !near; dj++) for (let dk = -1; dk <= 1; dk++) {
      if (di === 0 && dj === 0 && dk === 0) continue;
      if (surface.has(key(i + di, j + dj, k + dk))) { near = true; break; }
    }
    if (!near) flagged.push({ i, j, k, kind: 'isolated' });
  }
  const idx = new Map();
  flagged.forEach((f, n) => idx.set(key(f.i, f.j, f.k), n));
  const seen = new Uint8Array(flagged.length), spots = [];
  for (let s = 0; s < flagged.length; s++) {
    if (seen[s]) continue;
    const queue = [s]; seen[s] = 1;
    let count = 0, strong = false;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    while (queue.length) {
      const f = flagged[queue.pop()];
      count++; if (f.kind === 'hidden') strong = true;
      const c0 = [min[0] + f.i * h, min[1] + f.j * h, min[2] + f.k * h];
      for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], c0[a]); hi[a] = Math.max(hi[a], c0[a] + h); }
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const t = idx.get(key(f.i + dx, f.j + dy, f.k + dz));
        if (t !== undefined && !seen[t]) { seen[t] = 1; queue.push(t); }
      }
    }
    spots.push({ cells: count, kind: strong ? 'hidden' : 'isolated', min: lo, max: hi, center: [0, 1, 2].map(a => (lo[a] + hi[a]) / 2) });
  }
  spots.sort((a, b) => b.cells - a.cells);
  return { skipped: false, cells: flagged.length, hiddenCells: hidden, isolatedCells: flagged.length - hidden, surfaceCells: surface.size, spotCount: spots.length, spots: spots.slice(0, 50) };
}

/**
 * A default for "the thinnest feature to keep": 0.1% of the region's diagonal. With an imported mesh, its typical
 * triangle size, kept between 0.1% and 1% of the diagonal. (Measuring the mesh's thinnest wall comes later.)
 */
export function suggestThinnest(analysis, graph) {
  const r = analysis.region, diag = Math.hypot(r.max[0] - r.min[0], r.max[1] - r.min[1], r.max[2] - r.min[2]);
  const floor = 0.001 * diag, ceil = 0.01 * diag;
  let edge = null;
  graph.nodes.forEach((n) => {
    if (n.type !== 'importedGeometry') return;
    const a = getImportedAsset(n.params.assetId);
    if (!a) return;
    const { positions, indices } = a.geometry.mesh;
    const tris = indices.length / 3, step = Math.max(1, Math.floor(tris / 20000)), lens = [];
    for (let t = 0; t < tris; t += step) {
      const A = indices[3 * t] * 3, B = indices[3 * t + 1] * 3, C = indices[3 * t + 2] * 3;
      lens.push(Math.hypot(positions[A] - positions[B], positions[A + 1] - positions[B + 1], positions[A + 2] - positions[B + 2]),
                Math.hypot(positions[B] - positions[C], positions[B + 1] - positions[C + 1], positions[B + 2] - positions[C + 2]),
                Math.hypot(positions[C] - positions[A], positions[C + 1] - positions[A + 1], positions[C + 2] - positions[A + 2]));
    }
    lens.sort((x, y) => x - y);
    const med = lens[Math.floor(lens.length / 2)] * Math.abs(n.transform?.scale ?? 1);
    if (Number.isFinite(med) && med > 0) edge = edge === null ? med : Math.min(edge, med);
  });
  if (edge === null) return { thinnest: floor, basis: 'the 0.1% default of the export region\'s diagonal' };
  return { thinnest: Math.min(ceil, Math.max(floor, edge)), basis: `the imported mesh's typical triangle size (${edge.toPrecision(3)}), kept between 0.1% and 1% of the region's diagonal` };
}

/**
 * Does the surface reach the edge of the export region? If so, the exported mesh is cut there: fine for an infinite
 * shape (a plane, an uncapped cylinder), but a finite model that runs off the edge needs a bigger region.
 */
export function regionContact(analysis, search) {
  const { surfaceLeaves } = surfaceCellsOf(analysis, search);
  const h = search.h, names = ['x', 'y', 'z'];
  const n = [0, 1, 2].map(a => Math.ceil((search.region.max[a] - search.region.min[a]) / h - 1e-9));
  const faces = new Set();
  let cells = 0;
  for (const idx of surfaceLeaves) {
    let touch = false;
    for (let a = 0; a < 3; a++) {
      const i = search.leaves[3 * idx + a];
      if (i === 0) { faces.add(`${names[a]} min`); touch = true; }
      if (i === n[a] - 1) { faces.add(`${names[a]} max`); touch = true; }
    }
    if (touch) cells++;
  }
  return { touching: cells > 0, cells, faces: [...faces] };
}

// ═════════════════════════════════════════════════════════════════════════════
// B3: building the mesh from the surviving cells
// ═════════════════════════════════════════════════════════════════════════════

export { meshToSTL } from '../utils/stlExport.js';

/**
 * The scene, cut to the export region and closed with flat faces: the intersection of the scene with the region's box,
 * with the cut made `inset` inside the region's faces (use half a cell: then the cut's outline is resolved properly).
 * A finite shape that lies inside the region is unchanged. An infinite one (a plane, an uncapped cylinder, an infinite
 * tiling) becomes a closed solid. Run the search and build the mesh on THIS analysis, not on the raw one.
 */
export function cappedAnalysis(analysis, options = {}) {
  const region = options.region || analysis.region, inset = options.inset ?? 0;
  const c = [0, 1, 2].map(k => (region.min[k] + region.max[k]) / 2);
  const half = [0, 1, 2].map(k => (region.max[k] - region.min[k]) / 2 - inset);
  const g = (p) => Math.max(Math.abs(p.x - c[0]) - half[0], Math.abs(p.y - c[1]) - half[1], Math.abs((p.z || 0) - c[2]) - half[2]);
  return {
    ...analysis,
    region: { min: [...region.min], max: [...region.max] },
    cutRegion: { min: [0, 1, 2].map(k => c[k] - half[k]), max: [0, 1, 2].map(k => c[k] + half[k]) },
    capped: true, inset,
    field: (p) => Math.max(analysis.field(p), g(p)),                      // NaN stays NaN: a broken value is never hidden
    bound: (ball) => {
      const b = analysis.bound(ball), gc = g(ball.c);
      return { lo: Math.max(b.lo, gc - ball.r), hi: Math.max(b.hi, gc + ball.r), label: b.label };
    },
  };
}

// The six tetrahedra of a cube, all sharing the diagonal from corner 0 to corner 7. Corner c is at (c & 1, (c >> 1) & 1, c >> 2).
// Neighbouring cubes cut their shared face along the same diagonal, so the triangles always meet: no cracks.
const TETS = [[0, 1, 3, 7], [0, 1, 5, 7], [0, 2, 3, 7], [0, 2, 6, 7], [0, 4, 5, 7], [0, 4, 6, 7]];


/**
 * Merges the vertices that sit at exactly the same grid point (where the surface passes exactly through it), group by group, and
 * drops the triangles that collapse. A merge is made ONLY when it provably keeps the surface a proper surface: around the merged
 * vertex the remaining triangles must form one single fan, each neighbour used once on the way out and once on the way in.
 * Otherwise (two sheets touching at that point, a tiny island, a pinch) the group is left alone, so merging can never join two
 * parts or pinch a surface.
 */
function weldCoincident(indices, V, groups) {
  const T = indices.length / 3;
  const list = [];
  groups.forEach((g) => { if (g.length > 1) list.push(g); });
  if (list.length === 0) return { indices, groups: 0, merged: 0, refused: 0, removed: 0 };
  const gid = new Int32Array(V).fill(-1);
  list.forEach((g, n) => { for (const v of g) gid[v] = n; });
  const star = list.map(() => []);
  for (let t = 0; t < T; t++) {
    const a = gid[indices[3 * t]], b = gid[indices[3 * t + 1]], c = gid[indices[3 * t + 2]];
    if (a >= 0) star[a].push(t);
    if (b >= 0 && b !== a) star[b].push(t);
    if (c >= 0 && c !== a && c !== b) star[c].push(t);
  }
  const rep = new Int32Array(V);
  for (let v = 0; v < V; v++) rep[v] = v;
  const dead = new Uint8Array(T);
  let merged = 0, refused = 0, removed = 0;
  list.forEach((members, n) => {
    const target = members[0], inGroup = new Set(members);
    const map = (v) => (inGroup.has(v) ? target : rep[v]);
    const kept = [], collapsed = [];
    for (const t of star[n]) {
      if (dead[t]) continue;
      const a = map(indices[3 * t]), b = map(indices[3 * t + 1]), c = map(indices[3 * t + 2]);
      if (a === b || b === c || a === c) collapsed.push(t); else kept.push([a, b, c]);
    }
    if (kept.length < 3) { refused++; return; }
    // Triangle (target, u, w): the edge goes out to u and comes back from w. Around a proper vertex, every neighbour is used once
    // as "u" and once as "w", and u -> w must walk one single cycle through all of them.
    const next = new Map();
    let ok = true;
    for (const [a, b, c] of kept) {
      let u, w;
      if (a === target) { u = b; w = c; } else if (b === target) { u = c; w = a; } else if (c === target) { u = a; w = b; } else { ok = false; break; }
      if (next.has(u)) { ok = false; break; }
      next.set(u, w);
    }
    if (ok) {
      const ws = new Set(next.values());
      if (ws.size !== next.size) ok = false;
      else for (const u of next.keys()) if (!ws.has(u)) { ok = false; break; }
    }
    if (ok) {
      const start = next.keys().next().value;
      let cur = start, len = 0;
      do { cur = next.get(cur); len++; } while (cur !== start && len <= next.size + 1);
      if (!(cur === start && len === next.size)) ok = false;
    }
    if (!ok) { refused++; return; }
    for (const v of members) rep[v] = target;
    for (const t of collapsed) if (!dead[t]) { dead[t] = 1; removed++; }
    merged++;
  });
  const out = new Uint32Array(3 * (T - removed));
  let m = 0;
  for (let t = 0; t < T; t++) {
    if (dead[t]) continue;
    out[m++] = rep[indices[3 * t]]; out[m++] = rep[indices[3 * t + 1]]; out[m++] = rep[indices[3 * t + 2]];
  }
  return { indices: out, groups: list.length, merged, refused, removed };
}

/**
 * Builds the mesh from the undecided cells of a search. Negative values are inside; a grid point with value exactly 0
 * counts as outside. Time-sliced, cancellable, with a time cap.
 *
 * @returns {Promise<{status, reason, failure, complete, mesh: {positions, indices, vertexCount, triangleCount}, stats, h}>}
 *   status: 'completed' | 'incomplete' (time cap) | 'cancelled' | 'failed' (a value that is not a number).
 */
export async function buildMesh(analysis, search, options = {}) {
  const t0 = performance.now();
  const h = search.h, min = search.region.min, field = analysis.field;
  const n = [0, 1, 2].map(k => Math.ceil((search.region.max[k] - min[k]) / h - 1e-9));
  const NXp = n[0] + 2, NYp = n[1] + 2, NZp = n[2] + 2;
  if (NXp * NYp * NZp * 8 > Number.MAX_SAFE_INTEGER) throw new Error('buildMesh: the grid is too large to index.');
  const lat = (i, j, k) => i + NXp * (j + NYp * k);
  const tol = Math.min((options.snapTolerance ?? 0.002) * h, search.margin ?? Infinity);   // never larger than the margin the search used (see searchSurface)
  const maxMs = options.maxMs ?? 600000, sliceMs = options.sliceMs ?? 12;

  const pos = new Grow(Float64Array, 3 * 4096), idx = new Grow(Uint32Array, 3 * 4096);
  const values = new Map(), vertexOf = new Map(), groups = new Map();
  let vertexCount = 0, latticeEvals = 0, snapEvals = 0, maxResidual = 0, signChange = 0, failure = null, unconverged = 0, jumpEdges = 0, snappedPoints = 0, dropped = 0;
  const suspects = [];
  const px = (i) => min[0] + i * h, py = (j) => min[1] + j * h, pz = (k) => min[2] + k * h;

  const valueAt = (i, j, k) => {
    const key = lat(i, j, k);
    let v = values.get(key);
    if (v === undefined) {
      v = field({ x: px(i), y: py(j), z: pz(k) });
      latticeEvals++;
      if (!Number.isFinite(v)) { if (!failure) failure = { x: px(i), y: py(j), z: pz(k), value: v, where: 'a grid point' }; v = NaN; }
      else if (Math.abs(v) <= tol) {                  // within the tolerance of the surface: this grid point IS on the surface (consistent signs on faces that lie on grid planes)
        if (Math.abs(v) > maxResidual) maxResidual = Math.abs(v);
        v = 0; snappedPoints++;
      }
      values.set(key, v);
    }
    return v;
  };
  const newVertex = (x, y, z) => { pos.push(x); pos.push(y); pos.push(z); return vertexCount++; };
  // The surface vertex on one grid edge (corners p < q of the cube at i, j, k). Every edge has ITS OWN vertex, shared by every cell and
  // tetrahedron that uses the edge: that is what makes the surface closed by construction. Vertices that sit at the same grid point are
  // merged afterwards, and only where that is provably safe (see weldCoincident).
  const edgeVertex = (i, j, k, p, q, fp, fq) => {
    const ai = i + (p & 1), aj = j + ((p >> 1) & 1), ak = k + (p >> 2);
    const bi = i + (q & 1), bj = j + ((q >> 1) & 1), bk = k + (q >> 2);
    const key = lat(ai, aj, ak) * 8 + (q - p);
    let id = vertexOf.get(key);
    if (id !== undefined) return id;
    if (fp === 0 || fq === 0) {                       // the surface passes exactly through one end of this edge: the vertex sits there
      const zi = fp === 0 ? ai : bi, zj = fp === 0 ? aj : bj, zk = fp === 0 ? ak : bk;
      id = newVertex(px(zi), py(zj), pz(zk));
      vertexOf.set(key, id);
      const gk = lat(zi, zj, zk);
      let g = groups.get(gk);
      if (!g) { g = []; groups.set(gk, g); }
      g.push(id);
      return id;
    }
    const ax = px(ai), ay = py(aj), az = pz(ak), dx = px(bi) - ax, dy = py(bj) - ay, dz = pz(bk) - az;
    const at = (t) => field({ x: ax + t * dx, y: ay + t * dy, z: az + t * dz });
    // Move the vertex onto the true surface: Illinois method (a safeguarded false position that cannot stall).
    let tl = 0, fl = fp, tr = 1, fr = fq, t = fp / (fp - fq), v = 0, side = 0, ok = false;
    for (let iter = 0; iter < 60; iter++) {
      v = at(t); snapEvals++;
      if (!Number.isFinite(v)) { if (!failure) failure = { x: ax + t * dx, y: ay + t * dy, z: az + t * dz, value: v, where: 'a point on a grid edge' }; v = 0; ok = true; break; }
      if (Math.abs(v) <= tol) { ok = true; break; }
      if ((v < 0) === (fl < 0)) { tl = t; fl = v; if (side === -1) fr *= 0.5; side = -1; }
      else { tr = t; fr = v; if (side === 1) fl *= 0.5; side = 1; }
      if (tr - tl < 1e-12) break;                                 // the bracket has collapsed onto a place where the field jumps
      let tn = (tl * fr - tr * fl) / (fr - fl);
      if (!(tn > tl && tn < tr)) tn = 0.5 * (tl + tr);
      t = tn;
    }
    if (!ok) {
      unconverged++;
      const jump = tr - tl < 1e-12;
      if (jump) jumpEdges++;
      if (suspects.length < 6) {
        const along = [];
        for (let s = 0; s <= 8; s++) { const w = at(s / 8); along.push(Number.isFinite(w) ? Number(w.toPrecision(4)) : w); }
        suspects.push({ from: [ax, ay, az], to: [ax + dx, ay + dy, az + dz], t, residual: v, bracketWidth: tr - tl, jump, endValues: [fp, fq], alongTheEdge: along });
      }
    }
    if (Math.abs(v) > maxResidual) maxResidual = Math.abs(v);
    id = newVertex(ax + t * dx, ay + t * dy, az + t * dz);
    vertexOf.set(key, id);
    return id;
  };

  const vals = new Float64Array(8);
  const M = new Float64Array(9);
  // The surface vertex of the edge between tetrahedron corners a and b (their numbers inside the tetrahedron, 0 to 3).
  const edgeId = (i, j, k, tet, a, b) => (a < b
    ? edgeVertex(i, j, k, tet[a], tet[b], vals[tet[a]], vals[tet[b]])
    : edgeVertex(i, j, k, tet[b], tet[a], vals[tet[b]], vals[tet[a]]));
  const edgeMid = (i, j, k, tet, a, b, slot) => {
    const ca = tet[a], cb = tet[b];
    M[3 * slot]     = 0.5 * (px(i + (ca & 1)) + px(i + (cb & 1)));
    M[3 * slot + 1] = 0.5 * (py(j + ((ca >> 1) & 1)) + py(j + ((cb >> 1) & 1)));
    M[3 * slot + 2] = 0.5 * (pz(k + (ca >> 2)) + pz(k + (cb >> 2)));
  };
  // The triangle through the surface points of three tetrahedron edges, turned to face from the inside of the tetrahedron to its outside.
  // The turn is decided from the MIDDLES of the three edges, never from the vertices' own positions: a surface that passes exactly through a
  // grid point puts several vertices on the same spot, and a triangle with no area has no direction of its own. NO triangle is dropped here:
  // that is what keeps the surface closed. Triangles of no area are removed later, in weldCoincident, and only where that is provably safe.
  const emitTri = (i, j, k, tet, a1, b1, a2, b2, a3, b3, dx, dy, dz) => {
    const v1 = edgeId(i, j, k, tet, a1, b1), v2 = edgeId(i, j, k, tet, a2, b2), v3 = edgeId(i, j, k, tet, a3, b3);
    if (v1 === v2 || v2 === v3 || v1 === v3) { dropped++; return; }        // cannot happen (three different edges have three different vertices); counted so a test can prove it
    edgeMid(i, j, k, tet, a1, b1, 0); edgeMid(i, j, k, tet, a2, b2, 1); edgeMid(i, j, k, tet, a3, b3, 2);
    const ux = M[3] - M[0], uy = M[4] - M[1], uz = M[5] - M[2], vx = M[6] - M[0], vy = M[7] - M[1], vz = M[8] - M[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (nx * dx + ny * dy + nz * dz < 0) { idx.push(v1); idx.push(v3); idx.push(v2); } else { idx.push(v1); idx.push(v2); idx.push(v3); }
  };

  const processCell = (i, j, k) => {
    let neg = 0;
    for (let c = 0; c < 8; c++) { const v = valueAt(i + (c & 1), j + ((c >> 1) & 1), k + (c >> 2)); vals[c] = v; if (v < 0) neg++; }
    if (failure || neg === 0 || neg === 8) return;
    signChange++;
    for (const tet of TETS) {
      const ins = [], outs = [];
      for (let m = 0; m < 4; m++) (vals[tet[m]] < 0 ? ins : outs).push(m);
      if (ins.length === 0 || ins.length === 4) continue;
      let ax = 0, ay = 0, az = 0, bx = 0, by = 0, bz = 0;
      for (const m of ins) { const c = tet[m]; ax += px(i + (c & 1)); ay += py(j + ((c >> 1) & 1)); az += pz(k + (c >> 2)); }
      for (const m of outs) { const c = tet[m]; bx += px(i + (c & 1)); by += py(j + ((c >> 1) & 1)); bz += pz(k + (c >> 2)); }
      const dx = bx / outs.length - ax / ins.length, dy = by / outs.length - ay / ins.length, dz = bz / outs.length - az / ins.length;
      if (ins.length === 1) emitTri(i, j, k, tet, ins[0], outs[0], ins[0], outs[1], ins[0], outs[2], dx, dy, dz);
      else if (ins.length === 3) emitTri(i, j, k, tet, outs[0], ins[0], outs[0], ins[1], outs[0], ins[2], dx, dy, dz);
      else {
        emitTri(i, j, k, tet, ins[0], outs[0], ins[0], outs[1], ins[1], outs[1], dx, dy, dz);
        emitTri(i, j, k, tet, ins[0], outs[0], ins[1], outs[1], ins[1], outs[0], dx, dy, dz);
      }
    }
  };

  let status = 'completed', reason = null;
  const L = search.leafCount, leaves = search.leaves;
  let lastSlice = performance.now(), lastProgress = lastSlice;
  for (let c = 0; c < L; c++) {
    processCell(leaves[3 * c], leaves[3 * c + 1], leaves[3 * c + 2]);
    if (failure) {
      status = 'failed';
      reason = `the scene's value is not a number (${failure.value}) at (${failure.x.toFixed(4)}, ${failure.y.toFixed(4)}, ${failure.z.toFixed(4)}), ${failure.where}`;
      break;
    }
    if ((c & 63) === 63) {
      const now = performance.now();
      if (now - t0 > maxMs) { status = 'incomplete'; reason = 'the time limit was reached'; break; }
      if (now - lastSlice > sliceMs) {
        if (options.onProgress && now - lastProgress > 100) { options.onProgress({ fraction: c / L, triangles: idx.n / 3, elapsedMs: now - t0 }); lastProgress = now; }
        await yieldToBrowser();
        lastSlice = performance.now();
        if (options.shouldCancel && options.shouldCancel()) { status = 'cancelled'; reason = 'cancelled by the user'; break; }
      }
    }
  }
  if (options.onProgress) options.onProgress({ fraction: status === 'completed' ? 1 : L ? 0 : 1, triangles: idx.n / 3, elapsedMs: performance.now() - t0 });

  let indices = idx.view(), weld = null, before = null;
  if (status === 'completed' && options.weld !== false) {
    before = indices;
    weld = weldCoincident(indices, vertexCount, groups);
    indices = weld.indices;
  }
  const mesh = { positions: pos.view(), indices, vertexCount, triangleCount: indices.length / 3 };
  if (options.keepUnwelded && before) mesh.indicesBeforeWeld = before;     // for the tests: the closed-by-construction mesh before any merging
  return {
    status, reason, failure, h, region: search.region,
    complete: status === 'completed' && search.status === 'completed',
    mesh,
    stats: {
      leafCells: L, signChangeCells: signChange, latticeEvaluations: latticeEvals, snapEvaluations: snapEvals, vertices: vertexCount, triangles: indices.length / 3,
      maxVertexResidual: maxResidual, snapTolerance: tol, unconverged, jumpEdges, suspects, snappedPoints, droppedTriangles: dropped,
      weld: weld ? { groups: weld.groups, merged: weld.merged, refused: weld.refused, removedTriangles: weld.removed } : null,
      elapsedMs: performance.now() - t0,
    },
  };
}

/**
 * Checks a finished mesh. `analysis.field` is the scene's own value, used to judge the mesh independently of how it was built.
 *  edges        boundary (used once: a hole), nonManifold (used 3+ times), inconsistent (two triangles turn the same way)
 *  components   each separate part: triangles, vertices, edges, volume (negative = a cavity), genus (holes through it; null if not closed)
 *  orientation  of sampled triangles, how many face the wrong way (the scene's value must increase along the normal)
 *  hugging      how far triangle middles stray from the true surface (field value divided by the local slope)
 *  normals      angle between each triangle's normal and the scene's own slope direction
 */
export function checkMesh(analysis, mesh, options = {}) {
  const { positions, indices } = mesh, field = analysis.field;
  const V = positions.length / 3, T = indices.length / 3, h = options.h ?? 0.1;
  const sampleN = options.samples ?? 2000;
  if (T === 0) return { vertices: V, usedVertices: 0, triangles: 0, empty: true, closed: false, manifold: false, edges: { boundary: 0, nonManifold: 0, inconsistent: 0 }, vertexManifold: { checked: false, bad: 0, examples: [] }, components: [], componentCount: 0, volume: 0, degenerate: 0, slivers: 0, orientation: { sampled: 0, wrong: 0, smallReversed: 0, examples: [] }, hugging: null, normals: null };

  const parent = new Int32Array(V);
  for (let v = 0; v < V; v++) parent[v] = v;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const used = new Uint8Array(V), keys = new Float64Array(3 * T);
  let kn = 0;
  for (let t = 0; t < T; t++) {
    const a = indices[3 * t], b = indices[3 * t + 1], c = indices[3 * t + 2];
    used[a] = 1; used[b] = 1; used[c] = 1;
    let ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb;
    ra = find(b); rb = find(c); if (ra !== rb) parent[ra] = rb;
    keys[kn++] = (Math.min(a, b) * V + Math.max(a, b)) * 2 + (a < b ? 0 : 1);       // each edge, with the direction it is walked in
    keys[kn++] = (Math.min(b, c) * V + Math.max(b, c)) * 2 + (b < c ? 0 : 1);
    keys[kn++] = (Math.min(c, a) * V + Math.max(c, a)) * 2 + (c < a ? 0 : 1);
  }
  keys.sort();

  const comps = new Map();
  const rec = (r) => { let x = comps.get(r); if (!x) { x = { triangles: 0, vertices: 0, edges: 0, volume: 0, open: false }; comps.set(r, x); } return x; };
  let boundary = 0, nonManifold = 0, inconsistent = 0, boundaryZeroLength = 0;
  const boundaryExamples = [];
  for (let i = 0; i < kn;) {
    const base = Math.floor(keys[i] / 2);
    let j = i + 1;
    while (j < kn && Math.floor(keys[j] / 2) === base) j++;
    const count = j - i, comp = rec(find(Math.floor(base / V)));
    comp.edges++;
    if (count === 1) {
      boundary++; comp.open = true;
      const eu = Math.floor(base / V), ew = base - eu * V;      // the two ends of the open edge
      const elen = Math.hypot(positions[3 * eu] - positions[3 * ew], positions[3 * eu + 1] - positions[3 * ew + 1], positions[3 * eu + 2] - positions[3 * ew + 2]);
      if (elen < 1e-9 * h) boundaryZeroLength++;
      if (boundaryExamples.length < 3) boundaryExamples.push({ a: [positions[3 * eu], positions[3 * eu + 1], positions[3 * eu + 2]], b: [positions[3 * ew], positions[3 * ew + 1], positions[3 * ew + 2]], length: elen });
    }
    else if (count === 2) { if (!(keys[i] % 2 === 0 && keys[i + 1] % 2 === 1)) { inconsistent++; comp.open = true; } }
    else { nonManifold++; comp.open = true; }
    i = j;
  }
  // Zero-area triangles are harmless to the volume and the closedness, but their normals are noise: they are counted, not judged.
  let degenerate = 0, slivers = 0;
  const degTol = 1e-9 * h * h, sliverTol = 0.002 * h * h;
  for (let t = 0; t < T; t++) {
    const a = indices[3 * t] * 3, b = indices[3 * t + 1] * 3, c = indices[3 * t + 2] * 3;
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2], bx = positions[b], by = positions[b + 1], bz = positions[b + 2], cx = positions[c], cy = positions[c + 1], cz = positions[c + 2];
    const comp = rec(find(indices[3 * t]));
    comp.triangles++;
    comp.volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const area = 0.5 * Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (area < degTol) degenerate++;
    if (area < sliverTol) slivers++;
  }
  for (let v = 0; v < V; v++) if (used[v]) rec(find(v)).vertices++;
  const components = [...comps.values()].map(c => ({
    triangles: c.triangles, vertices: c.vertices, edges: c.edges, volume: c.volume, closed: !c.open,
    genus: c.open ? null : (2 - (c.vertices - c.edges + c.triangles)) / 2,
  }));

  // Vertex check: around every vertex the triangles must form ONE fan (a pinched vertex, where two sheets touch, fails this).
  const vertexManifold = { checked: false, bad: 0, examples: [] };
  if (boundary === 0 && nonManifold === 0 && inconsistent === 0) {
    vertexManifold.checked = true;
    const start = new Uint32Array(V + 1);
    for (let i = 0; i < 3 * T; i++) start[indices[i] + 1]++;
    let maxD = 0;
    for (let v = 0; v < V; v++) { if (start[v + 1] > maxD) maxD = start[v + 1]; start[v + 1] += start[v]; }
    const fill = start.slice(0, V), incident = new Uint32Array(3 * T);
    for (let t = 0; t < T; t++) for (let m = 0; m < 3; m++) incident[fill[indices[3 * t + m]]++] = t;
    const us = new Int32Array(maxD + 1), ws = new Int32Array(maxD + 1);
    for (let v = 0; v < V; v++) {
      const s = start[v], d = start[v + 1] - s;
      if (d === 0) continue;
      for (let q = 0; q < d; q++) {
        const t = incident[s + q], a = indices[3 * t], b = indices[3 * t + 1], c = indices[3 * t + 2];
        if (a === v) { us[q] = b; ws[q] = c; } else if (b === v) { us[q] = c; ws[q] = a; } else { us[q] = a; ws[q] = b; }
      }
      let cur = us[0], steps = 0, ok = true;
      do {
        let q = -1;
        for (let r = 0; r < d; r++) if (us[r] === cur) { q = r; break; }
        if (q < 0) { ok = false; break; }
        cur = ws[q]; steps++;
      } while (cur !== us[0] && steps <= d);
      if (!ok || cur !== us[0] || steps !== d) {
        vertexManifold.bad++;
        if (vertexManifold.examples.length < 3) vertexManifold.examples.push({ vertex: v, at: [positions[3 * v], positions[3 * v + 1], positions[3 * v + 2]], triangles: d });
      }
    }
  }

  // Independent checks against the scene's own value and slope (slivers skipped)
  const stride = Math.max(1, Math.floor(T / sampleN)), delta = 0.2 * h;
  let sampled = 0, wrong = 0, smallReversed = 0, skippedTiny = 0, unconfirmed = 0;
  const tinyVol = 8 * h * h * h;   // pieces smaller than eight cells have no reliable "outward" direction; the report warns about them separately
  const devs = [], angles = [], wrongExamples = [];
  let worst = null;
  for (let t = 0; t < T; t += stride) {
    const a = indices[3 * t] * 3, b = indices[3 * t + 1] * 3, c = indices[3 * t + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz), area = 0.5 * len;
    if (!(area >= sliverTol)) continue;
    if (Math.abs(comps.get(find(indices[3 * t])).volume) < tinyVol) { skippedTiny++; continue; }
    nx /= len; ny /= len; nz /= len;
    const mx = (positions[a] + positions[b] + positions[c]) / 3, my = (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3, mz = (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3;
    const fc = field({ x: mx, y: my, z: mz });
    const gx = (field({ x: mx + delta, y: my, z: mz }) - field({ x: mx - delta, y: my, z: mz })) / (2 * delta);
    const gy = (field({ x: mx, y: my + delta, z: mz }) - field({ x: mx, y: my - delta, z: mz })) / (2 * delta);
    const gz = (field({ x: mx, y: my, z: mz + delta }) - field({ x: mx, y: my, z: mz - delta })) / (2 * delta);
    if (!Number.isFinite(fc) || !Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(gz)) continue;
    const gl = Math.sqrt(gx * gx + gy * gy + gz * gz);
    if (gl < 1e-9) continue;
    sampled++;
    const dot = (nx * gx + ny * gy + nz * gz) / gl;
    // Near a sharp edge the scene's slope direction is not defined, and a very small triangle there can sit at any angle to it.
    // So only a clearly reversed triangle of real size counts as "wrong way"; smaller reversed ones are counted separately.
    // A triangle counts as "clearly wrong way" only if the scene's slope disagrees at EVERY scale tried. Near a crease the slope direction depends on
    // the step used to measure it, and a closed, consistently wound mesh cannot hold a lone flipped triangle, so a disagreement at one scale is the measurement.
    let reversed = dot < -0.5 && area >= 0.05 * h * h;
    if (reversed) {
      for (const dd of [0.05 * h, 0.6 * h]) {
        const ax2 = (field({ x: mx + dd, y: my, z: mz }) - field({ x: mx - dd, y: my, z: mz })) / (2 * dd);
        const ay2 = (field({ x: mx, y: my + dd, z: mz }) - field({ x: mx, y: my - dd, z: mz })) / (2 * dd);
        const az2 = (field({ x: mx, y: my, z: mz + dd }) - field({ x: mx, y: my, z: mz - dd })) / (2 * dd);
        const al2 = Math.sqrt(ax2 * ax2 + ay2 * ay2 + az2 * az2);
        if (!(al2 > 1e-9) || (nx * ax2 + ny * ay2 + nz * az2) / al2 >= -0.5) { reversed = false; break; }
      }
      if (!reversed) unconfirmed++;
    }
    if (reversed) { wrong++; if (wrongExamples.length < 3) wrongExamples.push({ at: [mx, my, mz], areaOverH2: area / (h * h), cosToSlope: dot, value: fc }); }
    else if (dot < 0) smallReversed++;
    const dev = Math.abs(fc) / gl;                                   // the first-order distance of the triangle middle from the true surface
    devs.push(dev);
    if (!worst || dev > worst.deviation) worst = { at: [mx, my, mz], deviation: dev, value: fc, slope: gl, areaOverH2: area / (h * h) };
    angles.push(Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI);
  }
  devs.sort((x, y) => x - y); angles.sort((x, y) => x - y);
  const q = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * (arr.length - 1)))] : null);
  const closed = boundary === 0 && nonManifold === 0 && inconsistent === 0;
  return {
    vertices: V, triangles: T, usedVertices: components.reduce((s, c) => s + c.vertices, 0),
    closed, manifold: closed && vertexManifold.checked && vertexManifold.bad === 0,
    edges: { boundary, nonManifold, inconsistent, boundaryZeroLength, boundaryExamples }, vertexManifold,
    components, componentCount: components.length, volume: components.reduce((s, c) => s + c.volume, 0), degenerate, slivers,
    orientation: { sampled, wrong, smallReversed, skippedTinyPart: skippedTiny, unconfirmedWrong: unconfirmed, examples: wrongExamples },
    hugging: devs.length ? { sampled: devs.length, max: devs[devs.length - 1], p99: q(devs, 0.99), median: q(devs, 0.5), worst } : null,
    normals: angles.length ? { sampled: angles.length, maxDeg: angles[angles.length - 1], p99Deg: q(angles, 0.99), medianDeg: q(angles, 0.5) } : null,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// B4a: the whole export run: private snapshot -> pre-flight -> search -> mesh -> checks -> file, with a report
// ═════════════════════════════════════════════════════════════════════════════

const SHAPE_LEAVES = new Set(['lineSegment', 'triangle', 'arc', 'circle', 'polytope', 'regularPolygon',
  'sphere', 'box', 'cylinder', 'capsule', 'torus', 'cone', 'plane', 'importedGeometry']);
const FLAT_SHAPES = new Set(['lineSegment', 'triangle', 'arc', 'circle', 'polytope', 'regularPolygon']);
const NOT_A_SHAPE = (type) => /Mapper$/.test(type) || type === 'timeNode' || type === 'oscillatorNode' || type === 'outputNode';
const roundTo = (x, d = 4) => (Number.isFinite(x) ? Number(x.toPrecision(d)) : x);

async function sha256Hex(text) {
  try {
    if (globalThis.crypto && crypto.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch (e) { /* fall through */ }
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;                      // not cryptographic: used only where SHA-256 is unavailable
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = Math.imul(h2 + c, 2654435761) >>> 0; }
  return 'x' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function outputNodeOf(g) { let out = null; g.nodes.forEach((n) => { if (n.type === 'outputNode') out = n; }); return out; }

/** Everything that feeds the Output node, found by walking the connections backwards. */
function reachableFromOutput(g) {
  const out = outputNodeOf(g), into = new Map(), seen = new Set();
  g.edges.forEach((e) => { let l = into.get(e.toNode); if (!l) { l = []; into.set(e.toNode, l); } l.push(e.fromNode); });
  if (!out) return { out, into, seen };
  seen.add(out.id);
  const stack = [out.id];
  while (stack.length) { const id = stack.pop(); for (const f of into.get(id) || []) if (!seen.has(f)) { seen.add(f); stack.push(f); } }
  return { out, into, seen };
}

/** The construction that is exported: the blocks that feed the Output node, their connections, and the Output node's placement. */
function constructionRecord(g) {
  const { out, seen } = reachableFromOutput(g);
  const nodes = [];
  g.nodes.forEach((n, id) => {
    if (!seen.has(id)) return;
    if (n === out) { const p = n.params || {}; nodes.push({ id, type: n.type, placement: [p.posX ?? 0, p.posY ?? 0, p.posZ ?? 0, p.rotateX ?? 0, p.rotateY ?? 0, p.rotateZ ?? 0] }); }
    else nodes.push({ id, type: n.type, params: n.params ?? null, transform: n.transform ?? null, mask: n.mask ?? null });
  });
  nodes.sort((a, b) => a.id - b.id);
  const edges = [];
  g.edges.forEach((e) => { if (seen.has(e.toNode) && seen.has(e.fromNode)) edges.push([e.fromNode, String(e.fromPort), e.toNode, String(e.toPort)]); });
  edges.sort((a, b) => (a[0] - b[0]) || (a[2] - b[2]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0));
  return { nodes, edges };
}

/** In the PRIVATE copy only: make the Output node show one chosen block (its own placement still applies). */
function rewireOutputTo(g, nodeId) {
  const out = outputNodeOf(g);
  if (!out) return { ok: false, error: 'There is no Output node.' };
  const node = g.nodes.get(nodeId);
  if (!node) return { ok: false, error: `Block ${nodeId} does not exist.` };
  if (NOT_A_SHAPE(node.type)) return { ok: false, error: `A "${node.type}" block does not make a shape, so it cannot be exported.` };
  (g.getAllIncomingEdges(out.id, 'sdf') || []).slice().forEach((e) => g.removeEdge(e.id));
  const first = SHAPE_LEAVES.has(node.type) ? 'sdf' : 'result';
  for (const port of [first, first === 'sdf' ? 'result' : 'sdf']) {
    try { g.addEdge(nodeId, port, out.id, 'sdf'); return { ok: true }; } catch (e) { /* try the other port */ }
  }
  return { ok: false, error: `Block ${nodeId} (${node.type}) could not be connected for export.` };
}

/** Are ALL the shapes in the scene infinite (a plane, an uncapped cylinder, flat 2D shapes, anything under an infinite tiling)? */
function classifyScene(g) {
  const { out, into, seen } = reachableFromOutput(g);
  if (!out) return { leaves: 0, infinite: 0, allInfinite: false };
  const reach = [...seen].map(id => g.nodes.get(id)).filter(Boolean);
  const bridged = reach.some(n => n.type === 'extrudeNode' || n.type === 'revolveNode');       // a flat shape that is extruded or revolved is finite
  const underTiling = new Set();
  reach.filter(n => n.type === 'tilingNode' && (n.params || {}).extent !== 'finite').forEach((t) => {
    const st = [t.id];
    while (st.length) { const id = st.pop(); for (const f of into.get(id) || []) if (!underTiling.has(f)) { underTiling.add(f); st.push(f); } }
  });
  const leaves = reach.filter(n => SHAPE_LEAVES.has(n.type));
  const isInfinite = (n) => n.type === 'plane' || (n.type === 'cylinder' && (n.params || {}).capped === 'no') || (FLAT_SHAPES.has(n.type) && !bridged) || underTiling.has(n.id);
  const infinite = leaves.filter(isInfinite).length;
  return { leaves: leaves.length, infinite, allInfinite: leaves.length > 0 && infinite === leaves.length };
}

/**
 * Does the (uncut) scene reach the six faces of the export box? Only the faces are examined: squares the bounds prove empty are
 * skipped, the others are split down to the grid size. If the work runs out before an answer, it counts as touching (the safe answer).
 */
export function regionFaceContact(analysis, box, h, options = {}) {
  const maxCalls = options.maxCalls ?? 300000, names = ['x', 'y', 'z'];
  const faces = [];
  let calls = 0, exhausted = false;
  for (let axis = 0; axis < 3; axis++) for (let side = 0; side < 2; side++) {
    const o1 = (axis + 1) % 3, o2 = (axis + 2) % 3, fixed = side ? box.max[axis] : box.min[axis];
    const stack = [[box.min[o1], box.min[o2], box.max[o1], box.max[o2]]];
    let hit = false;
    while (stack.length && !hit) {
      if (calls >= maxCalls) { exhausted = true; break; }
      const [a0, b0, a1, b1] = stack.pop();
      const c = [0, 0, 0]; c[axis] = fixed; c[o1] = (a0 + a1) / 2; c[o2] = (b0 + b1) / 2;
      const size = Math.max(a1 - a0, b1 - b0), ball = { c: { x: c[0], y: c[1], z: c[2] }, r: size * 0.7071067811865476 };
      calls++;
      const b = analysis.bound(ball);
      if (b.lo > 0) continue;                                           // provably outside the solid everywhere on this square
      if (b.hi < 0 || analysis.field(ball.c) < 0) { hit = true; break; }
      if (size <= h) {                                                  // as fine as the grid: look at the four corners as well
        for (const [pa, pb] of [[a0, b0], [a1, b0], [a0, b1], [a1, b1]]) {
          const q = [0, 0, 0]; q[axis] = fixed; q[o1] = pa; q[o2] = pb;
          if (analysis.field({ x: q[0], y: q[1], z: q[2] }) < 0) { hit = true; break; }
        }
        continue;
      }
      const am = (a0 + a1) / 2, bm = (b0 + b1) / 2;
      stack.push([a0, b0, am, bm], [am, b0, a1, bm], [a0, bm, am, b1], [am, bm, a1, b1]);
    }
    if (hit) faces.push(`${names[axis]} ${side ? 'max' : 'min'}`);
  }
  return { touching: faces.length > 0 || exhausted, faces, calls, exhausted };
}

/**
 * Everything the export needs to know BEFORE it starts, without building anything: a private snapshot at one time, the analysis of the
 * scene, the thinnest-feature default, the estimate of triangles, time and memory, and whether the scene reaches the region's edge.
 * options: { time, nodeId (export just this block), region, thinnest, triangleCap, shouldCancel }
 */
export async function preflightExport(graph, options = {}) {
  const time = options.time ?? 0;
  let snap;
  try { snap = makeSnapshot(graph, { time }); } catch (e) { return { ok: false, error: `The scene could not be copied for export: ${e.message}` }; }
  if (options.nodeId !== undefined && options.nodeId !== null) {
    const r = rewireOutputTo(snap.graph, options.nodeId);
    if (!r.ok) return { ok: false, error: r.error };
  }
  const analysis = analyzeField(snap.graph, snap.evaluator, { time, region: options.region });
  if (!analysis.ok) return { ok: false, error: analysis.error };
  const sug = suggestThinnest(analysis, snap.graph);
  const chosen = options.thinnest !== undefined && options.thinnest !== null;
  const thinnest = chosen ? options.thinnest : sug.thinnest;
  if (!(thinnest > 0)) return { ok: false, error: 'The thinnest feature must be a positive number.' };
  const capped = cappedAnalysis(analysis, { inset: 0.25 * thinnest });
  const triangleCap = options.triangleCap ?? 5000000;
  const estimate = await estimateExport(capped, { thinnest, triangleCap, shouldCancel: options.shouldCancel });
  if (estimate.cancelled) return { ok: false, cancelled: true, error: 'cancelled by the user' };
  const raw = regionFaceContact(analysis, capped.cutRegion, thinnest / 2);
  const kinds = classifyScene(snap.graph);
  const contact = { touching: raw.touching, faces: raw.faces, exhausted: raw.exhausted, infiniteOnly: raw.touching && kinds.allInfinite, shapes: kinds.leaves, infiniteShapes: kinds.infinite };
  const limitMB = (typeof performance !== 'undefined' && performance.memory) ? performance.memory.jsHeapSizeLimit / 1048576 : null;
  const memory = { limitMB, neededMB: estimate.ok ? estimate.trianglesHigh * 250 / 1e6 : null, allowedMB: limitMB ? 0.6 * limitMB : null, bytesPerTriangle: 250 };
  return {
    ok: true, snap, analysis, capped, time, thinnest, thinnestBasis: chosen ? 'chosen by you' : sug.basis, triangleCap, estimate, contact, memory,
    label: analysis.label, region: analysis.region, timeDependent: analysis.timeDependent || [], notes: [...new Set((analysis.notes || []).map(n => n.note))],
  };
}

const publicPre = (pre) => ({ thinnest: pre.thinnest, thinnestBasis: pre.thinnestBasis, triangleCap: pre.triangleCap, estimate: pre.estimate, contact: pre.contact, memory: pre.memory, label: pre.label, region: pre.region, time: pre.time, timeDependent: pre.timeDependent, notes: pre.notes });

/** The first thing that needs the user's decision before the export may start, or null. */
function blockingDecision(pre, o) {
  const est = pre.estimate;
  if (!est.ok) return { kind: 'noEstimate', message: `The size of the export could not be estimated (${est.reason}). Try a larger thinnest feature or a smaller region.` };
  if (!est.fitsCap && !o.allowOverCap) {
    return {
      kind: 'tooBig', suggestedThinnest: est.suggestedThinnest, estimate: est,
      message: `At a thinnest feature of ${roundTo(pre.thinnest)} the file would need about ${Math.round(est.triangles).toLocaleString('en-US')} triangles (up to ${Math.round(est.trianglesHigh).toLocaleString('en-US')}), more than the cap of ${pre.triangleCap.toLocaleString('en-US')}. A thinnest feature of about ${roundTo(est.suggestedThinnest)} would fit.`,
    };
  }
  const m = pre.memory;
  if (m.limitMB && m.neededMB > m.allowedMB && !o.allowOverMemory) {
    return { kind: 'memory', memory: m, message: `The export would need about ${Math.round(m.neededMB)} MB of memory, and this browser allows about ${Math.round(m.limitMB)} MB for a page. Use a larger thinnest feature or a smaller region.` };
  }
  if (pre.contact.touching && !pre.contact.infiniteOnly && !o.acknowledgeRegionEdge) {
    return {
      kind: 'regionEdge', faces: pre.contact.faces,
      message: `The scene reaches the edge of the export region${pre.contact.faces.length ? ' (' + pre.contact.faces.join(', ') + ')' : ''}, so the file would cut it off there.` +
        (pre.contact.infiniteShapes > 0 ? ' The scene mixes infinite shapes with finite ones, so it cannot tell which part is cut by design.' : '') +
        ' Enlarge the region, or confirm that the cut is what you want.',
    };
  }
  if (o.strict && pre.label !== 'proven') return { kind: 'strict', message: `Strict mode: only proven results may be exported, but this scene is "${pre.label}".` };
  return null;
}

const searchSummary = (s) => ({ status: s.status, reason: s.reason, cells: s.leafCount, calls: s.calls, label: s.label, unexplored: s.volumeShare.unexplored, proofViolations: s.verification.proven.violations, estimateViolations: s.verification.estimated.violations });

/**
 * The whole export. Returns { ok, status, reason, report, stl, mesh }.
 * status: 'done' | 'doneForced' | 'refused' | 'needsDecision' | 'cancelled' | 'incomplete' | 'failed' | 'empty' | 'checksFailed'
 * options: everything preflightExport takes, plus acknowledgeRegionEdge, allowOverCap, allowOverMemory, strict, force,
 *   buildStl (default true), maxSearchMs, maxBuildMs, maxLeaves, onProgress({stage, ...}), shouldCancel, preflight (a result of preflightExport).
 */
export async function exportScene(graph, options = {}) {
  const T0 = performance.now(), timings = {};
  const frameKey = options.frame ?? 'isoline';
  if (!EXPORT_FRAMES[frameKey]) return { ok: false, status: 'refused', reason: `Unknown export frame "${frameKey}". Use one of: ${Object.keys(EXPORT_FRAMES).join(', ')}.` };
  const pre = options.preflight || await preflightExport(graph, options);
  if (!pre.ok) return pre.cancelled ? { ok: false, status: 'cancelled', reason: pre.error } : { ok: false, status: 'refused', reason: pre.error };
  timings.preflightMs = performance.now() - T0;
  const need = blockingDecision(pre, options);
  if (need) return { ok: false, status: 'needsDecision', needs: need, reason: need.message, preflight: publicPre(pre) };

  const { capped, analysis, snap, thinnest } = pre;
  const stage = (name) => (options.onProgress ? (p) => options.onProgress({ stage: name, ...p }) : undefined);
  const cancelled = () => ({ ok: false, status: 'cancelled', reason: 'cancelled by the user' });

  let t = performance.now();
  const search = await searchSurface(capped, { thinnest, maxMs: options.maxSearchMs ?? 900000, maxLeaves: options.maxLeaves ?? 4000000, onProgress: stage('search'), shouldCancel: options.shouldCancel });
  timings.searchMs = performance.now() - t;
  if (search.status === 'cancelled') return cancelled();
  if (search.status !== 'completed') return { ok: false, status: 'incomplete', reason: `The search did not finish (${search.reason}), so nothing was exported.`, search: searchSummary(search) };
  if (search.leafCount === 0) return { ok: false, status: 'empty', reason: 'There is nothing to export: the export region contains no surface.', search: searchSummary(search) };

  t = performance.now();
  const sus = findSuspicious(capped, search);
  timings.thinFeatureCheckMs = performance.now() - t;
  const susSummary = sus.skipped ? { skipped: true, reason: sus.reason }
    : { skipped: false, cells: sus.cells, hiddenCells: sus.hiddenCells, isolatedCells: sus.isolatedCells, spotCount: sus.spotCount, spots: (sus.spots || []).slice(0, 10) };

  t = performance.now();
  const built = await buildMesh(capped, search, { maxMs: options.maxBuildMs ?? 1800000, onProgress: stage('build'), shouldCancel: options.shouldCancel });
  timings.buildMs = performance.now() - t;
  if (built.status === 'cancelled') return cancelled();
  if (built.status === 'failed') return { ok: false, status: 'failed', reason: `The export was stopped: ${built.reason}`, failure: built.failure };
  if (built.status !== 'completed') return { ok: false, status: 'incomplete', reason: `The mesh build did not finish (${built.reason}), so nothing was exported.` };
  if (built.mesh.triangleCount === 0) {
    return { ok: false, status: 'empty', suspicious: susSummary, search: searchSummary(search),
      reason: 'No surface was found at this setting.' + (susSummary.spotCount > 0 ? ` The check found ${susSummary.spotCount} place(s) that may hide a feature thinner than ${roundTo(thinnest)}: use a smaller thinnest feature.` : '') };
  }

  t = performance.now();
  const chk = checkMesh(capped, built.mesh, { h: search.h });
  timings.checkMs = performance.now() - t;

  // The second opinion: random lines, checked against the scene's own values. It does not use the mesh builder.
  let so = null;
  if (options.secondOpinion !== false) {
    t = performance.now();
    so = secondOpinion(capped, search, built.mesh, { linesPerAxis: options.linesPerAxis });
    timings.secondOpinionMs = performance.now() - t;
  }

  const st = built.stats;
  const checks = [
    { name: 'the mesh is closed (no open edges, none used three times, all turned consistently)', pass: chk.closed, detail: `${chk.edges.boundary} open, ${chk.edges.nonManifold} three-way, ${chk.edges.inconsistent} inconsistent` },
    { name: 'no pinched vertices (every vertex is the tip of one single fan)', pass: chk.vertexManifold.checked && chk.vertexManifold.bad === 0, detail: `${chk.vertexManifold.bad} pinched` },
    { name: 'the triangles face outward', pass: chk.orientation.wrong === 0 && chk.volume > 0, detail: `${chk.orientation.wrong} of ${chk.orientation.sampled} sampled face clearly the wrong way, total volume ${roundTo(chk.volume, 6)}` },
    { name: 'every vertex lies on the surface', pass: st.unconverged === 0 && st.maxVertexResidual <= 1.0001 * st.snapTolerance, detail: `largest distance ${st.maxVertexResidual.toExponential(2)}, ${st.unconverged} not converged` },
    { name: 'no triangle was dropped while building', pass: st.droppedTriangles === 0, detail: `${st.droppedTriangles} dropped` },
    { name: 'the spot-check of the search found no wrong "proven" decision', pass: search.verification.proven.violations === 0, detail: `${search.verification.proven.points + search.verification.estimated.points} points checked` },
  ];
  if (so) checks.push({ name: 'an independent check along random lines agrees with the mesh (the mesh is never more than 1.5 cells from the scene\'s surface, and every triangle faces the right way)', pass: so.pass, detail: `${so.lines} lines, ${so.fieldCrossings} crossings of the scene, ${so.meshCrossings} of the mesh: ${so.missing} missing, ${so.extra} extra, ${so.wrongDirection} wrong way` });
  if (so && options.strict) checks.push({ name: 'strict mode: no feature thinner than the setting was found missing', pass: so.thinMissing === 0, detail: `${so.thinMissing} found missing` });
  const allPass = checks.every(c => c.pass);

  const record = constructionRecord(snap.graph);
  const fingerprint = await sha256Hex(JSON.stringify(record));
  const imports = [];
  snap.graph.nodes.forEach((n) => {
    if (n.type !== 'importedGeometry' || !n.params) return;
    const a = getImportedAsset(n.params.assetId);
    imports.push({ block: n.id, assetId: n.params.assetId, name: (a && a.geometry && a.geometry.source && a.geometry.source.name) || null });
  });

  const label = worse(pre.label, search.label);
  const tinyLimit = 8 * search.h ** 3;
  const tiny = chk.components.filter(c => Math.abs(c.volume) < tinyLimit).length;
  const contact = pre.contact, acknowledged = !!options.acknowledgeRegionEdge && contact.touching && !contact.infiniteOnly;
  const warnings = [];
  if (label === 'estimated') warnings.push('Part of this scene is estimated, not proven (a decoration, a frozen part, or a block without a proof yet). The search may have skipped a region it should not have; the spot-check found no contradiction.');
  if (label === 'notGuaranteed') warnings.push('Some blocks cannot be bounded at all, so nothing is promised about what the search skipped.');
  if (pre.timeDependent.length) warnings.push(`This scene changes with time. The file is the state at time ${roundTo(pre.time, 5)}; blocks that change: ${pre.timeDependent.map(x => `#${x.id} ${x.type}`).join(', ')}.`);
  if (contact.touching && contact.infiniteOnly) warnings.push('The scene consists of infinite shapes. They are cut at the export region and closed with flat faces.');
  if (acknowledged) warnings.push(`The model reaches the edge of the export region (${contact.faces.join(', ') || 'a face'}) and is cut there, as you confirmed.`);
  if (susSummary.skipped) warnings.push(`The check for features thinner than the setting was skipped: ${susSummary.reason}`);
  else if (susSummary.spotCount > 0) warnings.push(`${susSummary.spotCount} place(s) may hide a feature thinner than ${roundTo(thinnest)} (${susSummary.hiddenCells} cells where something hides between the grid points, ${susSummary.isolatedCells} where nothing sees a surface yet one may be near). Use a smaller thinnest feature to resolve them.`);
  if (so && !so.pass) warnings.push(`An independent check along ${so.lines} random lines found places where the mesh and the scene disagree by more than ${roundTo(so.tolerance)}: ${so.missing} where the scene is solid and the mesh is not, ${so.extra} where the mesh has surface the scene does not, ${so.wrongDirection} where a triangle is turned the wrong way${so.examples.length ? ' (for example along ' + so.examples.slice(0, 3).map(e => `${e.axis} at ${e.at.join(', ')}`).join('; ') + ')' : ''}. Try a thinnest feature of about ${roundTo(thinnest / 2)}.`);
  if (so && so.thinMissing > 0) warnings.push(`At ${so.thinMissing} place(s) along the test lines a feature thinner than the setting is missing from the mesh (smoothed away${so.thinExamples.length ? ', for example along ' + so.thinExamples.slice(0, 3).map(e => `${e.axis} at ${e.at.join(', ')}`).join('; ') : ''}). Use a smaller thinnest feature (about ${roundTo(thinnest / 2)}) to keep such features.`);
  if (tiny > 0) warnings.push(`${tiny} separate piece(s) are smaller than about eight grid cells. They are real at this setting, but you may not want them.`);
  if (!allPass) warnings.push('One or more checks failed: the file should not be trusted.');

  const header = `Isoline export v1 fp=${fingerprint.slice(0, 8)} t=${roundTo(pre.time, 5)} h=${roundTo(search.h, 4)} ${label}${frameKey === 'isoline' ? '' : ' ' + frameKey}`;
  const provenance = {
    program: 'Isoline', format: 'binary STL', formatVersion: 1, created: new Date().toISOString(),
    construction: { fingerprint, blocks: record.nodes.length, exported: options.nodeId ?? 'the Output node' },
    time: pre.time, timeDependent: pre.timeDependent.map(x => ({ id: x.id, type: x.type })),
    settings: { thinnestFeature: thinnest, thinnestBasis: pre.thinnestBasis, cell: search.h, region: pre.region, cut: capped.cutRegion, triangleCap: pre.triangleCap, strict: !!options.strict, frame: frameKey },
    imports, frame: EXPORT_FRAMES[frameKey].label, frameKey, units: 'Isoline units (an STL file carries no units)',
  };
  timings.totalMs = performance.now() - T0;

  const report = {
    summary: `${chk.triangles.toLocaleString('en-US')} triangles, ${chk.componentCount} part(s), volume ${roundTo(chk.volume, 5)}; ${label}${allPass ? '' : '; CHECKS FAILED'}`,
    label, time: pre.time,
    mesh: { triangles: chk.triangles, vertices: chk.usedVertices, parts: chk.componentCount, partList: chk.components.slice(0, 50).map(c => ({ triangles: c.triangles, volume: roundTo(c.volume, 6), genus: c.genus, cavity: c.volume < 0 })), volume: roundTo(chk.volume, 8), closed: chk.closed, manifold: chk.manifold, noAreaTriangles: chk.degenerate, tinyPieces: tiny },
    settings: provenance.settings, edgeContact: { touching: contact.touching, faces: contact.faces, infiniteOnly: contact.infiniteOnly, acknowledged },
    timeDependent: pre.timeDependent, notes: pre.notes, warnings, suspicious: susSummary, secondOpinion: so,
    search: { cells: search.leafCount, calls: search.calls, ruledOut: search.volumeShare.ruledOut, proofViolations: search.verification.proven.violations, estimateViolations: search.verification.estimated.violations },
    estimate: { triangles: roundTo(pre.estimate.triangles), trianglesHigh: roundTo(pre.estimate.trianglesHigh), seconds: roundTo(pre.estimate.seconds), secondsHigh: roundTo(pre.estimate.secondsHigh) },
    checks, timings, provenance,
  };
  const ok = allPass || !!options.force;
  const fileMesh = () => applyExportFrame(built.mesh, frameKey);   // only the FILE is turned; the in-app mesh and every check stay in Isoline's frame
  const stl = (ok && options.buildStl !== false) ? writeSTL(fileMesh(), { header }) : null;
  const reason = allPass ? null : 'Some checks failed: ' + checks.filter(c => !c.pass).map(c => c.name).join('; ') + '.' + (so && !so.pass ? ` Try a thinnest feature of about ${roundTo(thinnest / 2)}.` : '');
  return { ok, status: allPass ? 'done' : (options.force ? 'doneForced' : 'checksFailed'), reason, report, stl, mesh: built.mesh, buildFile: () => writeSTL(fileMesh(), { header }) };
}

/**
 * Second opinion, independent of the mesh builder. Random straight lines (along x, y and z) are laid through the undecided cells. Along each
 * line the mesh crossings are found, and the mesh's inside/outside state is compared with the scene's own sign at fine sample points inside the
 * undecided cells and at the middle of every stretch the search skipped. A disagreement only counts if the point is MORE THAN `tolerance` (1.5 cells)
 * away from the scene's surface (the scene's own value is that distance), because a mesh built on a grid is allowed to cut sharp edges and
 * curves a little short. Three hard findings:
 *   missing / extra   the scene is solid and the mesh is not (or the other way round), at a point clearly away from the surface
 *   sheet             a mesh crossing that is far from the scene's surface (counted as extra)
 *   wrongDirection    a crossing whose triangle is turned the wrong way for the state it is in
 * One soft finding: thinMissing, a thin solid layer or gap (at most the thinnest-feature setting wide) of the scene with no mesh crossing near
 * either of its faces. Below the promise, so it is a warning, not a failure.
 * Evidence, not proof: a defect that no random line crosses, or one smaller than the tolerance, can still slip through.
 */
export function secondOpinion(analysis, search, mesh, options = {}) {
  const t0 = performance.now();
  const linesPerAxis = options.linesPerAxis ?? 120, S = options.samplesPerCell ?? 6;
  const h = search.h, min = search.region.min, field = analysis.field, L = search.leafCount, leaves = search.leaves;
  const tol = (options.tolerance ?? 1.5) * h, matchTol = 2 * h, thinWidth = options.thinWidth ?? 2 * h, thinDepth = 0.08 * h;
  const out = { lines: 0, fieldCrossings: 0, meshCrossings: 0, missing: 0, extra: 0, wrongDirection: 0, thinMissing: 0, examples: [], thinExamples: [], samplesPerCell: S, tolerance: tol, pass: true, elapsedMs: 0 };
  if (L === 0 || mesh.triangleCount === 0) { out.elapsedMs = performance.now() - t0; return out; }
  const n = [0, 1, 2].map(k => Math.ceil((search.region.max[k] - min[k]) / h - 1e-9));
  const P = mesh.positions, I = mesh.indices, T = mesh.triangleCount;
  const rng = makeRng(options.seed ?? 4242);
  const g = 2 * h;
  const note = (list, kind, a, u, v, pos) => {
    if (list.length >= 5) return;
    const at = [0, 0, 0]; at[a] = pos; at[(a + 1) % 3] = u; at[(a + 2) % 3] = v;
    list.push({ kind, axis: 'xyz'[a], at: at.map(x => roundTo(x, 5)) });
  };
  const cp = new Float64Array(256), cd = new Int8Array(256), ivLo = new Float64Array(256), ivHi = new Float64Array(256), ivDir = new Int8Array(256);

  for (let a = 0; a < 3; a++) {
    const c1 = (a + 1) % 3, c2 = (a + 2) % 3;
    // the undecided cells, as sorted keys: column (c1, c2) first, then the position along the axis
    const keys = new Float64Array(L);
    for (let i = 0; i < L; i++) keys[i] = (leaves[3 * i + c1] * n[c2] + leaves[3 * i + c2]) * n[a] + leaves[3 * i + a];
    keys.sort();
    // the triangles, in a flat grid over the other two axes
    const G1 = Math.max(1, Math.ceil((search.region.max[c1] - min[c1]) / g)), G2 = Math.max(1, Math.ceil((search.region.max[c2] - min[c2]) / g));
    const start = new Int32Array(G1 * G2 + 1);
    let i0 = 0, i1 = 0, j0 = 0, j1 = 0;
    const span = (t) => {
      const v0 = I[3 * t] * 3, v1 = I[3 * t + 1] * 3, v2 = I[3 * t + 2] * 3;
      const p1 = P[v0 + c1], q1 = P[v1 + c1], r1 = P[v2 + c1], p2 = P[v0 + c2], q2 = P[v1 + c2], r2 = P[v2 + c2];
      i0 = Math.max(0, Math.floor((Math.min(p1, q1, r1) - min[c1]) / g)); i1 = Math.min(G1 - 1, Math.floor((Math.max(p1, q1, r1) - min[c1]) / g));
      j0 = Math.max(0, Math.floor((Math.min(p2, q2, r2) - min[c2]) / g)); j1 = Math.min(G2 - 1, Math.floor((Math.max(p2, q2, r2) - min[c2]) / g));
    };
    for (let t = 0; t < T; t++) { span(t); for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) start[i * G2 + j + 1]++; }
    for (let c = 0; c < G1 * G2; c++) start[c + 1] += start[c];
    const fill = start.slice(0, G1 * G2), list = new Int32Array(start[G1 * G2]);
    for (let t = 0; t < T; t++) { span(t); for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) list[fill[i * G2 + j]++] = t; }

    // where the line through (u, v) crosses the mesh, and in which direction (+1: it leaves the solid, -1: it enters it), sorted along the line
    const crossingsAt = (u, v) => {
      const gi = Math.floor((u - min[c1]) / g), gj = Math.floor((v - min[c2]) / g);
      if (gi < 0 || gj < 0 || gi >= G1 || gj >= G2) return 0;
      let cnt = 0;
      for (let q = start[gi * G2 + gj]; q < start[gi * G2 + gj + 1] && cnt < 256; q++) {
        const t = list[q], v0 = I[3 * t] * 3, v1 = I[3 * t + 1] * 3, v2 = I[3 * t + 2] * 3;
        const x1 = P[v0 + c1], y1 = P[v0 + c2], x2 = P[v1 + c1], y2 = P[v1 + c2], x3 = P[v2 + c1], y3 = P[v2 + c2];
        const d = (y2 - y3) * (x1 - x3) + (x3 - x2) * (y1 - y3);
        if (Math.abs(d) < 1e-20) continue;
        const l1 = ((y2 - y3) * (u - x3) + (x3 - x2) * (v - y3)) / d, l2 = ((y3 - y1) * (u - x3) + (x1 - x3) * (v - y3)) / d, l3 = 1 - l1 - l2;
        if (l1 < 0 || l2 < 0 || l3 < 0) continue;
        cp[cnt] = l1 * P[v0 + a] + l2 * P[v1 + a] + l3 * P[v2 + a];
        cd[cnt] = ((x2 - x1) * (y3 - y1) - (y2 - y1) * (x3 - x1)) > 0 ? 1 : -1;
        cnt++;
      }
      for (let i = 1; i < cnt; i++) { const pv = cp[i], dv = cd[i]; let j = i - 1; while (j >= 0 && cp[j] > pv) { cp[j + 1] = cp[j]; cd[j + 1] = cd[j]; j--; } cp[j + 1] = pv; cd[j + 1] = dv; }
      return cnt;
    };

    for (let line = 0; line < linesPerAxis; line++) {
      const r = Math.floor(rng() * L);
      const ci1 = leaves[3 * r + c1], ci2 = leaves[3 * r + c2];
      const u = min[c1] + (ci1 + rng()) * h, v = min[c2] + (ci2 + rng()) * h;
      const base = (ci1 * n[c2] + ci2) * n[a];
      let lo = 0, hi = L;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (keys[mid] < base) lo = mid + 1; else hi = mid; }
      const m = crossingsAt(u, v);
      out.lines++; out.meshCrossings += m;
      const at = (pos) => { const c = [0, 0, 0]; c[c1] = u; c[c2] = v; c[a] = pos; return field({ x: c[0], y: c[1], z: c[2] }); };
      // "far from the surface" is decided by the scene's own proven bounds, never by reading the value as a distance: a ball of radius tol
      // around the point must be entirely inside, or entirely outside (a mapper such as Wave makes the value change up to several times faster than the distance)
      const farFrom = (pos, val) => {
        if (!(Math.abs(val) > 0)) return false;
        const c = [0, 0, 0]; c[c1] = u; c[c2] = v; c[a] = pos;
        const bb = analysis.bound({ c: { x: c[0], y: c[1], z: c[2] }, r: tol });
        return val < 0 ? bb.hi < 0 : bb.lo > 0;
      };

      // 1. a closed, outward-facing mesh is entered and left in turn: the first crossing enters, the next leaves, and so on
      let state = 0;
      for (let q = 0; q < m; q++) {
        if (cd[q] !== (state === 0 ? -1 : 1)) { out.wrongDirection++; note(out.examples, 'wrongDirection', a, u, v, cp[q]); }
        state ^= 1;
      }
      // 2. every mesh crossing must lie on the scene's surface (within the tolerance)
      for (let q = 0; q < m; q++) {
        const val = at(cp[q]);
        if (!Number.isNaN(val) && farFrom(cp[q], val)) { out.extra++; note(out.examples, 'sheet', a, u, v, cp[q]); }
      }
      // 3. the mesh's inside/outside state against the scene's sign: at fine samples in the undecided cells, and at the middle of each skipped stretch
      let ptr = 0, disagree = false, nF = 0, prevNeg = null, prevPos = 0, lastCell = -1;
      const compare = (pos, val) => {
        while (ptr < m && cp[ptr] < pos) ptr++;
        const meshInside = (ptr & 1) === 1, neg = val < 0;
        const bad = neg !== meshInside && farFrom(pos, val);
        if (bad && !disagree) {
          if (neg) { out.missing++; note(out.examples, 'missing', a, u, v, pos); } else { out.extra++; note(out.examples, 'extra', a, u, v, pos); }
        }
        disagree = bad;
      };
      for (let q = lo; q < L && keys[q] < base + n[a]; q++) {
        const ai = keys[q] - base;
        if (ai - lastCell > 1) {                              // cells the search proved cannot change sign: one point in the middle of the stretch is enough
          const gp = min[a] + 0.5 * (lastCell + 1 + ai) * h, gv = at(gp);
          if (!Number.isNaN(gv)) compare(gp, gv);
        }
        for (let s = 0; s < S; s++) {
          const pos = min[a] + (ai + (s + 0.5) / S) * h, val = at(pos);
          if (Number.isNaN(val)) continue;
          const neg = val < 0;
          if (prevNeg !== null && neg !== prevNeg && nF < 255) { ivLo[nF] = prevPos; ivHi[nF] = pos; ivDir[nF] = neg ? -1 : 1; nF++; }
          prevNeg = neg; prevPos = pos;
          compare(pos, val);
        }
        lastCell = ai;
      }
      if (lastCell >= 0 && n[a] - lastCell > 1) {
        const gp = min[a] + 0.5 * (lastCell + 1 + n[a]) * h, gv = at(gp);
        if (!Number.isNaN(gv)) compare(gp, gv);
      }
      out.fieldCrossings += nF;

      // 4. soft: a thin layer (or gap) of the scene whose two faces have no mesh crossing of the same direction nearby
      if (nF > 1) {
        const mid = (k) => 0.5 * (ivLo[k] + ivHi[k]);
        const cand = [];
        for (let k = 0; k < nF; k++) for (let j = 0; j < m; j++) if (cd[j] === ivDir[k]) { const d = Math.abs(cp[j] - mid(k)); if (d <= matchTol) cand.push([d, k, j]); }
        cand.sort((x, y) => x[0] - y[0]);
        const fm = new Uint8Array(nF), mm = new Uint8Array(m);
        for (const [, k, j] of cand) if (!fm[k] && !mm[j]) { fm[k] = 1; mm[j] = 1; }       // each mesh crossing is used once, the closest pairs first
        for (let k = 0; k + 1 < nF; k++) {
          if (fm[k] || fm[k + 1]) continue;
          if (mid(k + 1) - mid(k) > thinWidth) continue;
          const val = at(0.5 * (mid(k) + mid(k + 1)));
          if (!Number.isNaN(val) && Math.abs(val) >= thinDepth) { out.thinMissing++; note(out.thinExamples, 'thin', a, u, v, 0.5 * (mid(k) + mid(k + 1))); }
        }
      }
    }
  }
  out.pass = out.missing === 0 && out.extra === 0 && out.wrongDirection === 0;
  out.elapsedMs = performance.now() - t0;
  return out;
}

/**
 * The orientations a file can be written in. Isoline's own frame has Y up. Most slicers and CAD tools expect Z up:
 * 'zup' turns the model a quarter turn about the X axis, (x, y, z) -> (x, -z, y). A proper rotation: orientation and volume are unchanged.
 */
export const EXPORT_FRAMES = {
  isoline: { label: 'Isoline frame (Y up)' },
  zup: { label: 'Z up (a quarter turn about X: x, y, z become x, -z, y)' },
};

/** The mesh as it will be written. Returns the same object for Isoline's own frame, a copy with turned positions otherwise. */
export function applyExportFrame(mesh, frame) {
  if (!frame || frame === 'isoline') return mesh;
  if (frame !== 'zup') throw new Error(`unknown export frame "${frame}"`);
  const P = mesh.positions, Q = new P.constructor(P.length);
  for (let i = 0; i < P.length; i += 3) { Q[i] = P[i]; Q[i + 1] = -P[i + 2]; Q[i + 2] = P[i + 1]; }
  return Object.assign(Object.create(Object.getPrototypeOf(mesh)), mesh, { positions: Q });
}

// ═════════════════════════════════════════════════════════════════════════════
// The decoration proof (Emboss / Engrave): interval arithmetic instead of an estimated speed limit
// ═════════════════════════════════════════════════════════════════════════════
//
// At every point the evaluator gives  F = host + w * (C - host)  with 0 <= w <= 1, where C is the "decorated" value. A weighted average of two
// numbers lies between them, so over any ball  F  lies inside  hull(host over the ball, C over the ball).  The weight w never has to be bounded.
//   painted stroke, no guest:  C = blend(host, relief),  relief = max(distance to the stroke - width, |host| - depth)
//   guest shape:               C = blend(host, guest(m)),  m = the blended coordinate frame of the decoration
// For the guest case m is enclosed over the ball in two ways, and the smaller enclosure is used:
//   1. the evaluator's own formulas (evaluateBlendedFrame in frameField.js) run on intervals; when the frames could degenerate over the ball this is not possible;
//   2. a coarse enclosure that holds for ANY valid frame: m is a rotation of (p - anchor) plus a curvature sag, so |m| <= D + (1/2) S D^2, with D the largest
//      distance from the ball to a frame that has weight there and S the largest curvature among those frames.
// Nothing here is estimated: a loose enclosure only makes the search look at more blocks, never miss one.

export const embedProofStats = { balls: 0, natural: 0, coarse: 0, inactive: 0, pruned: 0 };

const BIG_VALUE = 1e6;
const iaMk = (lo, hi) => ({ lo, hi });
const iaAdd = (a, b) => iaMk(a.lo + b.lo, a.hi + b.hi);
const iaSub = (a, b) => iaMk(a.lo - b.hi, a.hi - b.lo);
const iaMulC = (a, c) => (c >= 0 ? iaMk(a.lo * c, a.hi * c) : iaMk(a.hi * c, a.lo * c));
const iaMul = (a, b) => { const q1 = a.lo * b.lo, q2 = a.lo * b.hi, q3 = a.hi * b.lo, q4 = a.hi * b.hi; return iaMk(Math.min(q1, q2, q3, q4), Math.max(q1, q2, q3, q4)); };
const iaSq = (a) => (a.lo >= 0 ? iaMk(a.lo * a.lo, a.hi * a.hi) : a.hi <= 0 ? iaMk(a.hi * a.hi, a.lo * a.lo) : iaMk(0, Math.max(a.lo * a.lo, a.hi * a.hi)));
const iaDiv = (a, b) => iaMul(a, iaMk(1 / b.hi, 1 / b.lo));                  // b must be positive
const iaInter = (a, b) => { const lo = Math.max(a.lo, b.lo), hi = Math.min(a.hi, b.hi); return lo <= hi ? iaMk(lo, hi) : iaMk((lo + hi) / 2, (lo + hi) / 2); };
const iaFinite = (a) => Number.isFinite(a.lo) && Number.isFinite(a.hi);
const vaDot = (a, b) => iaAdd(iaAdd(iaMul(a[0], b[0]), iaMul(a[1], b[1])), iaMul(a[2], b[2]));
const vaNorm2 = (a) => iaAdd(iaAdd(iaSq(a[0]), iaSq(a[1])), iaSq(a[2]));    // the squared length: never negative
const vaSub = (a, b) => [iaSub(a[0], b[0]), iaSub(a[1], b[1]), iaSub(a[2], b[2])];
const vaScale = (a, s) => [iaMul(a[0], s), iaMul(a[1], s), iaMul(a[2], s)];
const vaCross = (a, b) => [iaSub(iaMul(a[1], b[2]), iaMul(a[2], b[1])), iaSub(iaMul(a[2], b[0]), iaMul(a[0], b[2])), iaSub(iaMul(a[0], b[1]), iaMul(a[1], b[0]))];
const wendlandK = (x) => { if (x >= 1) return 0; const t = 1 - x; return t * t * t * t * (4 * x + 1); };      // the evaluator's kernel; it never increases with distance
const padInterval = (b) => { const e = 1e-9 * (1 + Math.abs(b.lo) + Math.abs(b.hi)); return { lo: b.lo - e, hi: b.hi + e, label: b.label }; };

/** The per-frame constants of evaluateBlendedFrame, laid out once: centre, normal, tangent, the six entries of the lifted curvature tensor, and its size. */
function prepareFrames(frames) {
  return frames.map((f) => {
    const T = f.T, B = f.B, N = f.N;
    return {
      c: [f.c0.x, f.c0.y, f.c0.z], N: [N.x, N.y, N.z], T: [T.x, T.y, T.z],
      H: [
        f.Sxx * T.x * T.x + f.Syy * B.x * B.x + 2 * f.Sxy * T.x * B.x,
        f.Sxx * T.x * T.y + f.Syy * B.x * B.y + f.Sxy * (T.x * B.y + T.y * B.x),
        f.Sxx * T.x * T.z + f.Syy * B.x * B.z + f.Sxy * (T.x * B.z + T.z * B.x),
        f.Sxx * T.y * T.y + f.Syy * B.y * B.y + 2 * f.Sxy * T.y * B.y,
        f.Sxx * T.y * T.z + f.Syy * B.y * B.z + f.Sxy * (T.y * B.z + T.z * B.y),
        f.Sxx * T.z * T.z + f.Syy * B.z * B.z + 2 * f.Sxy * T.z * B.z,
      ],
      sn: Math.abs(0.5 * (f.Sxx + f.Syy)) + Math.hypot(0.5 * (f.Sxx - f.Syy), f.Sxy),     // the largest curvature of this frame
    };
  });
}

/**
 * Where can the blended coordinate frame send the points of the ball (c, r)? Returns { inactive } (the frames have no weight anywhere in the ball) or
 * { ball, coarse } (a ball that certainly contains every mapped point; coarse is true when only the coarse enclosure could be used).
 */
function frameMapEnclosure(P, h, c, r) {
  const n = P.length, W = new Array(n), live = [];
  let sumLo = 0, sumHi = 0;
  for (let i = 0; i < n; i++) {
    const f = P[i], dc = Math.hypot(c.x - f.c[0], c.y - f.c[1], c.z - f.c[2]);
    const hi = wendlandK(Math.max(0, dc - r) / h), lo = wendlandK((dc + r) / h);
    W[i] = iaMk(lo, hi); sumLo += lo; sumHi += hi;
    if (hi > 0) live.push(i);
  }
  if (sumHi < 1e-8) return { inactive: true };                      // the evaluator treats these points as having no frame: the field is the host there
  // the coarse enclosure, valid for any valid frame
  let D = 0, Smax = 0;
  for (const i of live) { const f = P[i]; D = Math.max(D, Math.hypot(c.x - f.c[0], c.y - f.c[1], c.z - f.c[2]) + r); Smax = Math.max(Smax, f.sn); }
  const rho = D + 0.5 * Smax * D * D;
  const coarse = { ball: { c: { x: 0, y: 0, z: 0 }, r: rho }, coarse: true };
  // the tight enclosure
  const sumW = iaMk(Math.max(sumLo, 1e-8), sumHi);
  const avg = (get) => {                                            // a weighted average of per-frame values: the interval quotient, cut down by the range of the values themselves
    let lo = 0, hi = 0, vlo = Infinity, vhi = -Infinity;
    for (const i of live) { const v = get(P[i]), t = iaMulC(W[i], v); lo += t.lo; hi += t.hi; if (v < vlo) vlo = v; if (v > vhi) vhi = v; }
    return iaInter(iaDiv(iaMk(lo, hi), sumW), iaMk(vlo, vhi));
  };
  const c0 = [avg(f => f.c[0] - c.x), avg(f => f.c[1] - c.y), avg(f => f.c[2] - c.z)];        // the blended anchor, relative to the ball's centre
  const Nr = [avg(f => f.N[0]), avg(f => f.N[1]), avg(f => f.N[2])];
  const Tr = [avg(f => f.T[0]), avg(f => f.T[1]), avg(f => f.T[2])];
  const Hm = [0, 1, 2, 3, 4, 5].map(k => avg(f => f.H[k]));
  const nn = vaNorm2(Nr);
  if (!(nn.lo > 0.0025)) return coarse;                              // the blended normal could vanish
  const nl = iaMk(Math.sqrt(nn.lo), Math.sqrt(nn.hi));
  const N = Nr.map(x => iaInter(iaDiv(x, nl), iaMk(-1, 1)));
  const Tp = vaSub(Tr, vaScale(N, vaDot(Tr, N)));
  const tt = vaNorm2(Tp);
  if (!(tt.lo > 0.0025)) return coarse;                              // the blended tangent could vanish (the evaluator then switches to a helper direction)
  const tl = iaMk(Math.sqrt(tt.lo), Math.sqrt(tt.hi));
  const T = Tp.map(x => iaInter(iaDiv(x, tl), iaMk(-1, 1)));
  const B = vaCross(N, T).map(x => iaInter(x, iaMk(-1, 1)));
  const r0 = [Hm[0], Hm[1], Hm[2]], r1 = [Hm[1], Hm[3], Hm[4]], r2 = [Hm[2], Hm[4], Hm[5]];
  const HT = [vaDot(r0, T), vaDot(r1, T), vaDot(r2, T)], HB = [vaDot(r0, B), vaDot(r1, B), vaDot(r2, B)];
  const Sxx = vaDot(T, HT), Syy = vaDot(B, HB), Sxy = vaDot(T, HB);
  const dx = [0, 1, 2].map(k => iaSub(iaMk(-r, r), c0[k]));            // p - c0, for every p in the ball
  const lx = vaDot(dx, T), ly = vaDot(dx, B), lz = vaDot(dx, N);
  const sag = iaMulC(iaAdd(iaAdd(iaMul(Sxx, iaSq(lx)), iaMulC(iaMul(Sxy, iaMul(lx, ly)), 2)), iaMul(Syy, iaSq(ly))), 0.5);
  const box = [lx, ly, iaSub(lz, sag)].map(b => (iaFinite(b) ? iaInter(b, iaMk(-rho, rho)) : null));
  if (box.some(b => !b)) return coarse;
  const cen = box.map(b => (b.lo + b.hi) / 2), rad = 0.5 * Math.hypot(box[0].hi - box[0].lo, box[1].hi - box[1].lo, box[2].hi - box[2].lo);
  const tan2lo = iaAdd(iaSq(box[0]), iaSq(box[1])).lo;                // the smallest squared sideways distance from the anchor over the ball
  return rad < rho ? { ball: { c: { x: cen[0], y: cen[1], z: cen[2] }, r: rad }, coarse: false, tan2lo } : coarse;
}

/** Painted stroke, no guest. Returns an oracle, or null when this block is not a painted-stroke decoration. */
function strokeReliefProof(ctx, node, H, hostNode, make) {
  const p = node.params || {};
  const mask = p.regionId > 0 ? (hostNode.regions?.find(r => r.id === p.regionId) ?? null) : hostNode.mask;
  if (!(maskHasContent(mask) && mask.mode !== 'curvatureFlood')) return null;
  const w = Math.max(p.width ?? 0.06, 1e-4), d = Math.max(p.depth ?? 0.08, 1e-4), seam = p.seamSmoothness ?? 0;
  const op = p.operation === 'engrave' ? 'difference' : 'union';
  const pmask = maskToParentSpace(mask, hostNode.transform);   // the proof's ball centres are in parent space
  const reach = w + d, ungated = { ...pmask, normalThreshold: -1 }, domeR = computeMaskDomeRadius(pmask.samples, pmask.falloffRadius);
  const bound = (ball) => {
    const hb = H.bound(ball);
    if (!finiteIv(hb)) return FULL(hb.label);
    if (hb.lo >= reach || hb.hi <= -reach) return hb;                // too far from the host surface: the field IS the host
    const D = evaluateMaskDistance(ungated, ball.c);                   // the distance to the stroke without the fold gate: never larger than the gated one the evaluator uses
    const near = Math.max(0, (Number.isFinite(D) ? D : domeR) - ball.r);
    if (near >= reach) return hb;                                      // too far from the stroke
    const absLo = hb.lo > 0 ? hb.lo : hb.hi < 0 ? -hb.hi : 0;
    const relief = { lo: Math.max(near - w, absLo - d), hi: BIG_VALUE, label: LABEL.PROVEN };
    const cb = rBound(op, hb, relief, seam);
    if (!finiteIv(cb)) return FULL(worse(hb.label, cb.label));
    return padInterval({ lo: Math.min(hb.lo, cb.lo), hi: Math.max(hb.hi, cb.hi), label: worse(hb.label, cb.label) });
  };
  return make(H.label, bound, { notes: ['painted stroke: proven by interval arithmetic (the result lies between the host and the relief; the distance to the stroke can shrink no faster than the ball\'s radius)'] });
}

/** Emboss / engrave. Returns an oracle, or null when no proof applies (a tiling host, or a decoration this proof does not recognise): the caller then keeps the estimate. */
function embedProof(ctx, node, H, hostNode, guestEdges, make) {
  if (hostNode.type === 'tilingNode') return null;
  if (guestEdges.length === 0) return strokeReliefProof(ctx, node, H, hostNode, make);
  let tree = null;
  try { tree = ctx.ev._evaluateNode(node).result._hsegTree; } catch (e) { return null; }
  if (!tree || !Array.isArray(tree.children) || tree.children.length !== guestEdges.length) return null;
  const kids = [];
  for (let i = 0; i < tree.children.length; i++) {
    const sem = tree.children[i].node && tree.children[i].node.semantic;
    const mp = sem && sem.mapper && sem.mapper.kind === 'embedding' ? sem.mapper.parameters : null;
    const cm = sem && sem.geometry && sem.geometry.kind === 'embedCombine' ? sem.geometry.parameters : null;
    if (!mp || !cm || !Array.isArray(mp.frames) || mp.frames.length === 0 || !(mp.bandwidth > 0) || !mp.domain || !Object.values(mp.domain).every(Number.isFinite)) return null;
    const rp = tree.children[i].region && tree.children[i].region.parameters ? tree.children[i].region.parameters : {};
    kids.push({
      P: prepareFrames(mp.frames), h: mp.bandwidth, domain: mp.domain, op: cm.operation === 'engrave' ? 'difference' : 'union', seam: cm.seamSmoothness ?? 0, G: buildOracle(ctx, guestEdges[i].fromNode),
      depth: Number.isFinite(rp.depth) ? rp.depth : Infinity,                                   // the region rejects every point farther than this from the host surface
      rs: rp.regionSize !== undefined && rp.regionSize > 0 ? rp.regionSize : null,              // an anchor-based region also rejects points farther than this sideways
    });
  }
  const bound = (ball) => {
    const hb = H.bound(ball);
    const act = kids.filter(k => distToBox(ball.c, k.domain) <= ball.r);
    if (!act.length) return hb;                                        // outside every decoration region the field IS the host
    if (!finiteIv(hb)) return FULL(hb.label);
    let lo = hb.lo, hi = hb.hi, label = hb.label;
    for (const k of act) {
      if (hb.lo >= k.depth || hb.hi <= -k.depth) { embedProofStats.pruned++; continue; }      // too far from the host surface: this decoration's region test rejects every point here
      embedProofStats.balls++;
      const me = frameMapEnclosure(k.P, k.h, ball.c, ball.r);
      if (me.inactive) { embedProofStats.inactive++; continue; }
      if (!me.coarse && k.rs !== null && me.tan2lo >= k.rs * k.rs) { embedProofStats.pruned++; continue; }   // too far from the anchor sideways: the weight is zero
      if (me.coarse) embedProofStats.coarse++; else embedProofStats.natural++;
      const gb = k.G.bound(me.ball);
      if (gb.lo === Infinity && gb.hi === Infinity) continue;           // an empty guest changes nothing
      const cb = rBound(k.op, hb, gb, k.seam);
      if (!finiteIv(cb)) return FULL(worse(label, worse(hb.label, gb.label)));
      lo = Math.min(lo, cb.lo); hi = Math.max(hi, cb.hi); label = worse(label, cb.label);
    }
    return padInterval({ lo, hi, label });
  };
  const staticLabel = kids.reduce((l, k) => worse(l, k.G.label), H.label);
  return make(staticLabel, bound, { localization: kids.map(k => k.domain), notes: ['decoration: proven by interval arithmetic over the coordinate frames and the guest\'s own bound (where the frames could fold over themselves a coarser enclosure is used: slower, never wrong)'] });
}