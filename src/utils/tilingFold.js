// src/utils/tilingFold.js
//
// Extracted from NodeEvaluator.js's private _buildTilingFoldFn, so
// src/hseg/ equivalence work can call the EXACT SAME fold logic
// production uses, rather than a hand-copied reimplementation. Pure
// extraction — no behavior changed.
//
// Given a tilingNode's params, returns (point) => foldedPoint — maps any
// point in infinite (or finite-clamped) repeated space back to the
// single representative tile the pattern is built from.

export function buildTilingFoldFn(params) {
  const { lattice, periodX, periodY, offsetX, offsetY, extent, countX, countY } = params;
  const finite = extent === 'finite';
  const clampIdx = (v, half) => Math.max(-half, Math.min(half, v));
  const hx = Math.floor(Math.round(countX ?? 3) / 2);
  const hy = Math.floor(Math.round(countY ?? 3) / 2);

  const foldSquare = (pt) => {
    const x = pt.x - offsetX, y = pt.y - offsetY;
    if (finite) {
      const ix = clampIdx(Math.round(x / periodX), hx);
      const iy = clampIdx(Math.round(y / periodY), hy);
      return { x: x - ix * periodX, y: y - iy * periodY, z: pt.z };
    }
    const tx = ((x + periodX / 2) % periodX + periodX) % periodX - periodX / 2;
    const ty = ((y + periodY / 2) % periodY + periodY) % periodY - periodY / 2;
    return { x: tx, y: ty, z: pt.z };
  };

  const foldHexTri = (pt, divisor) => {
    const x = pt.x - offsetX, y = pt.y - offsetY;
    const p = periodX / divisor;
    const a1x = p, a1y = 0, a2x = p * 0.5, a2y = p * Math.sqrt(3) / 2;
    const det = a1x * a2y - a1y * a2x;
    const u = (a2y * x - a2x * y) / det;
    const v = (-a1y * x + a1x * y) / det;
    let ru = Math.round(u), rv = Math.round(v);
    if (finite) { ru = clampIdx(ru, hx); rv = clampIdx(rv, hy); }
    return { x: x - (ru * a1x + rv * a2x), y: y - (ru * a1y + rv * a2y), z: pt.z };
  };

  const foldBrick = (pt) => {
    const x = pt.x - offsetX, y = pt.y - offsetY;
    if (finite) {
      const rowIdx = clampIdx(Math.round(y / periodY), hy);
      const xOff = ((rowIdx % 2) + 2) % 2 === 0 ? 0 : periodX / 2;
      const ix = clampIdx(Math.round((x + xOff) / periodX), hx);
      return { x: x - ix * periodX - xOff, y: y - rowIdx * periodY, z: pt.z };
    }
    const row  = Math.floor(((y + periodY / 2) % periodY + periodY) % periodY / (periodY / 2));
    const xOff = row % 2 === 0 ? 0 : periodX / 2;
    const tx   = ((x + xOff + periodX / 2) % periodX + periodX) % periodX - periodX / 2;
    const ty   = ((y + periodY / 2) % periodY + periodY) % periodY - periodY / 2;
    return { x: tx, y: ty, z: pt.z };
  };

  if (lattice === 'hexagonal')  return (pt) => foldHexTri(pt, 1);
  if (lattice === 'triangular') return (pt) => foldHexTri(pt, Math.sqrt(3));
  if (lattice === 'brick')      return foldBrick;
  return foldSquare;
}

/**
 * Fold a mask's sample POSITIONS only (x,y,z) through the same fold a
 * tiling host applies to query points — normals/tangents/curvature/weight
 * are left untouched, since the fold is pure translation/mod identification
 * in position space and has no effect on local differential geometry.
 *
 * WHY THIS IS NEEDED: a mask painted on a tiling host is recorded in that
 * host's own local (pre-transform) space — same convention every node's
 * mask uses — but NEVER folded into the representative tile. A stroke
 * painted two periods over sits at e.g. x≈6; a query point folds to x≈0.
 * Without folding the mask too, the two coordinate systems never agree
 * and the painted effect silently fails to appear.
 *
 * @param {object} mask    a mask object (createEmptyMask() shape)
 * @param {Function} foldFn  (point) => foldedPoint, from buildTilingFoldFn
 * @returns {object} shallow-copied mask with folded sample positions
 */
export function foldMaskSamplesForTiling(mask, foldFn) {
  if (!mask || !Array.isArray(mask.samples) || mask.samples.length === 0) return mask;

  // Fold every sample, and record each sample's lattice SHIFT (how far the fold
  // moved it). Two consecutive samples with different shifts came from
  // different cells; after folding, a segment between them would cut across the
  // representative tile along a line that never existed on the surface.
  // Path-mode masks only: a curvatureFlood region is an unordered cloud with no
  // segments, so folding it needs no cuts.
  const EPS = 1e-6;
  const folded = [];
  const shifts = [];
  mask.samples.forEach(s => {
    const f = foldFn({ x: s.x, y: s.y, z: s.z });
    shifts.push({ x: s.x - f.x, y: s.y - f.y });
    folded.push({ ...s, x: f.x, y: f.y, z: f.z });
  });

  if (mask.mode === 'curvatureFlood') return { ...mask, samples: folded };

  const breaks = new Set(mask.strokeBreaks || []);
  let split = false;
  for (let i = 1; i < shifts.length; i++) {
    if (breaks.has(i)) continue;
    if (Math.abs(shifts[i].x - shifts[i - 1].x) > EPS ||
        Math.abs(shifts[i].y - shifts[i - 1].y) > EPS) {
      breaks.add(i);
      split = true;
    }
  }

  const out = { ...mask, samples: folded };
  if (split) {
    out.strokeBreaks = [...breaks].sort((a, b) => a - b);
    // Persisted lengths are aligned to the ORIGINAL stroke list; the stroke
    // count just changed, so drop them and let consumers recompute.
    out.strokeLengths = [];
    warnOnce(
      `split:${folded.length}:${out.strokeBreaks.join(',')}`,
      'Tiling host: a painted stroke crosses a cell boundary. It was split at the seam ' +
      'for rendering only (the stored stroke is unchanged); a small gap is expected there.'
    );
  }
  return out;
}

// ── One-time warnings ──────────────────────────────────────────────────────
// generate() runs every rendered frame, so any diagnostic emitted from it must
// be de-duplicated or it will spam the console at 60 Hz.
const _warnedKeys = new Set();
export function warnOnce(key, message) {
  if (_warnedKeys.has(key)) return;
  _warnedKeys.add(key);
  console.warn(message);
}
export function resetTilingWarnings() { _warnedKeys.clear(); }

// ── Lattice geometry for the seam diagnostic ───────────────────────────────
/**
 * Translation basis of the tiling lattice, in the tile's folded local space.
 * Returns null for lattices/extents where a simple basis isn't defined
 * (finite extents, and 'brick', whose fold is row-index dependent).
 */
export function getTilingLatticeBasis(params) {
  const { lattice, periodX, periodY, extent } = params;
  if ((extent ?? 'infinite') === 'finite') return null;
  const px = periodX ?? 3, py = periodY ?? 3;
  if (lattice === 'hexagonal' || lattice === 'triangular') {
    const p = px / (lattice === 'triangular' ? Math.sqrt(3) : 1);
    return { a1: { x: p, y: 0 }, a2: { x: p * 0.5, y: p * Math.sqrt(3) / 2 } };
  }
  if (lattice === 'brick') return null;
  return { a1: { x: px, y: 0 }, a2: { x: 0, y: py } };
}

/**
 * Does a decoration centred at localAnchor (folded space, centred on the
 * origin) with lateral reach `reach` extend past the cell boundary? Returns the
 * nearest boundary point + distance, or null. Heuristic: the cell is taken as
 * the Voronoi cell of the lattice origin.
 */
export function seamCrossingInfo(params, localAnchor, reach) {
  const basis = getTilingLatticeBasis(params);
  if (!basis) return null;
  let best = null;
  for (let sa = -1; sa <= 1; sa++) {
    for (let sb = -1; sb <= 1; sb++) {
      if (sa === 0 && sb === 0) continue;
      const Lx = sa * basis.a1.x + sb * basis.a2.x;
      const Ly = sa * basis.a1.y + sb * basis.a2.y;
      const L2 = Lx * Lx + Ly * Ly;
      const Ln = Math.sqrt(L2);
      const dist = (L2 / 2 - (localAnchor.x * Lx + localAnchor.y * Ly)) / Ln; // distance to the bisector with that neighbour
      if (dist < reach && (!best || dist < best.dist)) {
        best = { dist, point: { x: localAnchor.x + (Lx / Ln) * dist, y: localAnchor.y + (Ly / Ln) * dist } };
      }
    }
  }
  return best;
}

// ── Certified seam-clearance check ─────────────────────────────────────────
// Question: can a decoration's support cross a tiling cell boundary where the
// host surface exists? Answered by Lipschitz branch-and-bound over the support
// bound (union of kernel balls), using the FOLD ITSELF as the cell oracle.
//
// Soundness: 'clear' is certified provided (a) the support lies inside the union
// of balls of radius `bandwidth` around the frame centres (kernel compact
// support) and (b) `hostValueFn` is `lipschitz`-Lipschitz. Resolution: a
// truncated sliver thinner than half the leaf cell (bandwidth * minCellFraction/2)
// could be missed. 'possible' is conservative (balls are looser than the true
// active region). 'unknown' = no Lipschitz bound, or the eval budget ran out.
const _seamCache = new Map();

export function certifySeamClearance(opts) {
  const {
    cacheKey, foldFn, hostValueFn, anchorPre, localAnchor, frameCenters,
    bandwidth, depth, lipschitz, minCellFraction = 1 / 16, budget = 200000,
  } = opts;
  if (cacheKey && _seamCache.has(cacheKey)) return _seamCache.get(cacheKey);
  const done = (r) => {
    if (cacheKey) { if (_seamCache.size > 200) _seamCache.clear(); _seamCache.set(cacheKey, r); }
    return r;
  };
  if (!isFinite(lipschitz)) return done({ status: 'unknown', reason: 'no Lipschitz bound for the host value' });

  // Folded coords = pre-fold coords - T for any point in the anchor's cell.
  const T = { x: anchorPre.x - localAnchor.x, y: anchorPre.y - localAnchor.y };
  const cellKey = (p) => {
    const f = foldFn({ x: p.x, y: p.y, z: p.z });
    return `${Math.round((p.x - f.x) * 1e5)},${Math.round((p.y - f.y) * 1e5)}`;
  };
  const key0 = cellKey(anchorPre);
  const centers = frameCenters.map(c => ({ x: c.x + T.x, y: c.y + T.y, z: c.z }));

  const lo = { x: Infinity, y: Infinity, z: Infinity }, hi = { x: -Infinity, y: -Infinity, z: -Infinity };
  centers.forEach(c => ['x', 'y', 'z'].forEach(k => {
    lo[k] = Math.min(lo[k], c[k] - bandwidth); hi[k] = Math.max(hi[k], c[k] + bandwidth);
  }));
  const half0 = Math.max(hi.x - lo.x, hi.y - lo.y, hi.z - lo.z) / 2;
  const minHalf = bandwidth * minCellFraction / 2;

  const stack = [{ c: { x: (lo.x + hi.x) / 2, y: (lo.y + hi.y) / 2, z: (lo.z + hi.z) / 2 }, h: half0 }];
  let evals = 0;
  while (stack.length) {
    const { c, h } = stack.pop();
    const hd = h * Math.sqrt(3);                                   // half-diagonal of the cube
    if (centers.every(ct => Math.hypot(c.x - ct.x, c.y - ct.y, c.z - ct.z) - hd > bandwidth)) continue; // outside every ball
    const v = hostValueFn({ x: c.x - T.x, y: c.y - T.y, z: c.z });
    if (++evals > budget) return done({ status: 'unknown', reason: 'evaluation budget exceeded' });
    if (Math.abs(v) - lipschitz * hd > depth) continue;             // certified: host is out of the depth band here
    if (h <= minHalf) {
      if (cellKey(c) !== key0) return done({ status: 'possible', witness: { ...c } });
      continue;
    }
    const q = h / 2;
    for (const sx of [-q, q]) for (const sy of [-q, q]) for (const sz of [-q, q]) {
      stack.push({ c: { x: c.x + sx, y: c.y + sy, z: c.z + sz }, h: q });
    }
  }
  return done({ status: 'clear' });
}