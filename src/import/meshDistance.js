// src/import/meshDistance.js
//
// Mesh queries for imported geometry:
//   1. BVH (tree of boxes over the triangles), built lazily and cached per mesh.
//   2. Signed-distance evaluator: nearest triangle -> unsigned distance -> sign by a
//      pluggable classifier (default: ray parity). Negative inside, positive outside.
//   3. Self-intersection detection: a separate, time-sliced, resumable, cancellable stage.
//
// WHAT THE SIGN IS: a CLASSIFICATION of a point as inside/outside/ambiguous. It assumes a closed,
// manifold mesh (import validation checks that). It is not a proof that the mesh is a valid solid.
// On an open or self-intersecting mesh the ray votes can disagree; the evaluator then reports
// 'ambiguous' instead of guessing.
//
// IMMUTABILITY: imported meshes are treated as immutable. Changing a mesh's contents in place cannot
// be detected; call invalidateMeshBVH(mesh) afterwards. Replacing mesh.positions / mesh.indices
// (or changing their length) is detected automatically.
//
// ── TOLERANCES (units and purpose) ──
// DISTANCE tolerance, in model units: meshTolerances(bounds).distance =
//     max( diagonal * 1e-9 , largest |coordinate| * 1e-13 )
//   First term: scales with model size, so a model in millimetres and one in metres behave alike.
//   Second term: float64 noise floor for models far from the origin.
//   Used for: (a) "on the surface" snapping in the evaluator, (b) padding of ray/box tests so a ray is
//   never lost to rounding, (c) snapping tiny plane distances to zero in the triangle/triangle test,
//   (d) the coplanarity thresholds, (e) padding of the self-intersection overlap boxes.
// DIMENSIONLESS constants (not model units, deliberately not tied to the distance tolerance):
//   BARY_TOL     slack on barycentric coordinates in segment/triangle tests
//   ANGLE_TOL    cross product of two UNIT vectors (the sine of an angle) below which they count as parallel
//   PARALLEL_TOL |det| relative to |dir||e1||e2| below which a segment counts as parallel to a triangle

import { computeBounds } from './validateMesh.js';

const _now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const BARY_TOL = 1e-9;
const ANGLE_TOL = 1e-9;
const PARALLEL_TOL = 1e-14;

export function meshTolerances(bounds) {
  const maxAbs = Math.max(...bounds.min.map(Math.abs), ...bounds.max.map(Math.abs));
  return { distance: Math.max(bounds.diagonal * 1e-9, maxAbs * 1e-13) };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. BVH
// ═══════════════════════════════════════════════════════════════════════════

const _bvhCache = new WeakMap();   // mesh -> { positions, indices, posLen, idxLen, byLeaf: Map(leafSize -> bvh) }

/** Cached per mesh and leafSize. See the IMMUTABILITY note in the header. */
export function getMeshBVH(mesh, options = {}) {
  const leafSize = Math.max(1, options.leafSize ?? 4);
  let entry = _bvhCache.get(mesh);
  if (!entry || entry.positions !== mesh.positions || entry.indices !== mesh.indices ||
      entry.posLen !== mesh.positions.length || entry.idxLen !== mesh.indices.length) {
    entry = { positions: mesh.positions, indices: mesh.indices,
              posLen: mesh.positions.length, idxLen: mesh.indices.length, byLeaf: new Map() };
    _bvhCache.set(mesh, entry);
  }
  let bvh = entry.byLeaf.get(leafSize);
  if (!bvh) { bvh = buildMeshBVH(mesh, { leafSize }); entry.byLeaf.set(leafSize, bvh); }
  return bvh;
}

/** Call after changing a mesh's contents in place. */
export function invalidateMeshBVH(mesh) { _bvhCache.delete(mesh); }

/** The cached BVH of a mesh if one has been built (never builds one). Used for memory accounting. */
export function peekMeshBVH(mesh) {
  const e = _bvhCache.get(mesh);
  return e ? (e.byLeaf.get(4) || [...e.byLeaf.values()][0] || null) : null;
}

// Quickselect (Hoare partition): rearranges order[lo..hi] so the element of rank k
// is in place, with smaller centroid keys before it and larger after.
function _select(order, cent, axis, lo, hi, k) {
  while (hi > lo) {
    const mid = (lo + hi) >> 1;
    const a = cent[order[lo] * 3 + axis], b = cent[order[mid] * 3 + axis], c = cent[order[hi] * 3 + axis];
    const pivot = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c)); // median of three
    let i = lo, j = hi;
    while (i <= j) {
      while (cent[order[i] * 3 + axis] < pivot) i++;
      while (cent[order[j] * 3 + axis] > pivot) j--;
      if (i <= j) { const t = order[i]; order[i] = order[j]; order[j] = t; i++; j--; }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return;
  }
}

/**
 * @param {{positions: Float64Array, indices: Uint32Array}} mesh
 * @returns BVH: flat arrays. Node n has bounds nodeBounds[n*6 .. n*6+5] (min xyz, max xyz) and
 *   nodeInfo[n*3 .. n*3+2] = leaf ? [start, count, 1] : [leftNode, rightNode, 0]
 *   (start indexes triOrder, which lists triangle ids in tree order).
 */
export function buildMeshBVH(mesh, options = {}) {
  const { positions, indices } = mesh;
  const leafSize = Math.max(1, options.leafSize ?? 4);
  const nF = indices.length / 3;
  if (nF === 0) throw new Error('buildMeshBVH: mesh has no triangles.');

  const cent = new Float64Array(nF * 3);
  const triOrder = new Uint32Array(nF);
  for (let f = 0; f < nF; f++) {
    const a = indices[f * 3] * 3, b = indices[f * 3 + 1] * 3, c = indices[f * 3 + 2] * 3;
    cent[f * 3]     = (positions[a]     + positions[b]     + positions[c])     / 3;
    cent[f * 3 + 1] = (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3;
    cent[f * 3 + 2] = (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3;
    triOrder[f] = f;
  }

  // Every leaf holds at least leafSize>>1 triangles (or 1), which bounds the node count.
  const maxNodes = Math.max(1, Math.ceil(nF / Math.max(1, leafSize >> 1)) * 2);
  const nodeBounds = new Float64Array(maxNodes * 6);
  const nodeInfo = new Int32Array(maxNodes * 3);
  let nodeCount = 1;
  const work = [[0, 0, nF - 1]];

  while (work.length) {
    const [node, lo, hi] = work.pop();
    let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    let cmnx = Infinity, cmny = Infinity, cmnz = Infinity, cmxx = -Infinity, cmxy = -Infinity, cmxz = -Infinity;
    for (let k = lo; k <= hi; k++) {
      const t = triOrder[k];
      for (let v = 0; v < 3; v++) {
        const p = indices[t * 3 + v] * 3;
        const x = positions[p], y = positions[p + 1], z = positions[p + 2];
        if (x < mnx) mnx = x; if (x > mxx) mxx = x;
        if (y < mny) mny = y; if (y > mxy) mxy = y;
        if (z < mnz) mnz = z; if (z > mxz) mxz = z;
      }
      const cx = cent[t * 3], cy = cent[t * 3 + 1], cz = cent[t * 3 + 2];
      if (cx < cmnx) cmnx = cx; if (cx > cmxx) cmxx = cx;
      if (cy < cmny) cmny = cy; if (cy > cmxy) cmxy = cy;
      if (cz < cmnz) cmnz = cz; if (cz > cmxz) cmxz = cz;
    }
    const nb = node * 6;
    nodeBounds[nb] = mnx; nodeBounds[nb + 1] = mny; nodeBounds[nb + 2] = mnz;
    nodeBounds[nb + 3] = mxx; nodeBounds[nb + 4] = mxy; nodeBounds[nb + 5] = mxz;

    const count = hi - lo + 1;
    if (count <= leafSize) {
      nodeInfo[node * 3] = lo; nodeInfo[node * 3 + 1] = count; nodeInfo[node * 3 + 2] = 1;
      continue;
    }
    const ex = cmxx - cmnx, ey = cmxy - cmny, ez = cmxz - cmnz;
    const axis = ex >= ey && ex >= ez ? 0 : (ey >= ez ? 1 : 2);
    const mid = (lo + hi) >> 1;
    _select(triOrder, cent, axis, lo, hi, mid);

    if (nodeCount + 2 > maxNodes) throw new Error('buildMeshBVH: internal node budget exceeded.');
    const left = nodeCount++, right = nodeCount++;
    nodeInfo[node * 3] = left; nodeInfo[node * 3 + 1] = right; nodeInfo[node * 3 + 2] = 0;
    work.push([left, lo, mid], [right, mid + 1, hi]);
  }

  const bounds = computeBounds(positions);
  return {
    positions, indices, triOrder, triCount: nF, nodeCount,
    nodeBounds: nodeBounds.slice(0, nodeCount * 6),
    nodeInfo: nodeInfo.slice(0, nodeCount * 3),
    bounds, tol: meshTolerances(bounds), leafSize,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2a. Nearest triangle (unsigned distance)
// ═══════════════════════════════════════════════════════════════════════════

const _cp = new Float64Array(3);

// Closest point on triangle abc to p (Ericson, "Real-Time Collision Detection").
// Writes the point to out[0..2] and returns the squared distance.
function _closestPointTri(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, out) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let qx, qy, qz;
  if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
  else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { qx = bx; qy = by; qz = bz; }
    else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const v = d1 / (d1 - d3);
        qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz;
      } else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
        const d5 = abx * cpx + aby * cpy + abz * cpz;
        const d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) { qx = cx; qy = cy; qz = cz; }
        else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            const w = d2 / (d2 - d6);
            qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz;
          } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
              const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
              qx = bx + w * (cx - bx); qy = by + w * (cy - by); qz = bz + w * (cz - bz);
            } else {
              const denom = 1 / (va + vb + vc);
              const v = vb * denom, w = vc * denom;
              qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
            }
          }
        }
      }
    }
  }
  out[0] = qx; out[1] = qy; out[2] = qz;
  const dx = px - qx, dy = py - qy, dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

function _boxDist2(nb, o, px, py, pz) {
  const dx = Math.max(nb[o] - px, 0, px - nb[o + 3]);
  const dy = Math.max(nb[o + 1] - py, 0, py - nb[o + 4]);
  const dz = Math.max(nb[o + 2] - pz, 0, pz - nb[o + 5]);
  return dx * dx + dy * dy + dz * dz;
}

const _nnNode = new Int32Array(256), _nnDist = new Float64Array(256);

/** @returns {{dist2, triangle, x, y, z}} the nearest surface point (written into `out`). */
export function nearestTriangle(bvh, px, py, pz, out = {}, maxDist2 = Infinity) {
  const { positions: pos, indices: idx, triOrder, nodeBounds: nb, nodeInfo: ni } = bvh;
  // maxDist2: optional search cap. Nothing farther than this is considered; if nothing is closer, triangle is -1.
  let best = maxDist2, bestTri = -1, bx = 0, by = 0, bz = 0;
  let sp = 1;
  _nnNode[0] = 0; _nnDist[0] = _boxDist2(nb, 0, px, py, pz);
  while (sp > 0) {
    sp--;
    if (_nnDist[sp] >= best) continue;
    const n = _nnNode[sp], o = n * 3;
    if (ni[o + 2] === 1) {
      const end = ni[o] + ni[o + 1];
      for (let k = ni[o]; k < end; k++) {
        const t = triOrder[k];
        const ia = idx[t * 3] * 3, ib = idx[t * 3 + 1] * 3, ic = idx[t * 3 + 2] * 3;
        const d2 = _closestPointTri(px, py, pz, pos[ia], pos[ia + 1], pos[ia + 2],
          pos[ib], pos[ib + 1], pos[ib + 2], pos[ic], pos[ic + 1], pos[ic + 2], _cp);
        if (d2 < best) { best = d2; bestTri = t; bx = _cp[0]; by = _cp[1]; bz = _cp[2]; }
      }
    } else {
      const l = ni[o], r = ni[o + 1];
      const dl = _boxDist2(nb, l * 6, px, py, pz), dr = _boxDist2(nb, r * 6, px, py, pz);
      // push the farther child first so the nearer one is examined first
      if (dl < dr) {
        if (dr < best) { _nnNode[sp] = r; _nnDist[sp++] = dr; }
        if (dl < best) { _nnNode[sp] = l; _nnDist[sp++] = dl; }
      } else {
        if (dl < best) { _nnNode[sp] = l; _nnDist[sp++] = dl; }
        if (dr < best) { _nnNode[sp] = r; _nnDist[sp++] = dr; }
      }
    }
  }
  out.dist2 = best; out.triangle = bestTri; out.x = bx; out.y = by; out.z = bz;
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// 2b. Ray crossings (the basis of the ray-parity classification)
// ═══════════════════════════════════════════════════════════════════════════
//
// A ray through exactly an edge or a corner would normally be counted by both neighbouring triangles
// (or by none). To avoid that, each edge function is given a sign as if the ray were moved by an
// infinitesimal amount (eps, eps^2) in the plane perpendicular to its dominant axis. The sign is never
// zero (except for a projected-to-a-point edge), and it is exactly antisymmetric, so two triangles
// sharing an edge see opposite signs for it. Triangles seen exactly edge-on never count.
//
// IN EXACT ARITHMETIC this makes the crossing count consistent for a closed mesh. IN FLOATING POINT it
// is a robust heuristic, not a proof: rounding can make a near-degenerate configuration inconsistent,
// and an open or self-intersecting mesh has no well-defined parity at all. That is why the classifier
// below votes over several rays and can answer 'ambiguous'.

const _rayStack = new Int32Array(256);

function _makeRay(dx, dy, dz) {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz) || (dx === 0 && dy === 0 && dz === 0)) {
    throw new Error(`Ray direction must be finite and non-zero (got ${dx}, ${dy}, ${dz}).`);
  }
  const m = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));
  dx /= m; dy /= m; dz /= m;
  const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
  const kz = ax >= ay && ax >= az ? 0 : (ay >= az ? 1 : 2);
  let kx = (kz + 1) % 3, ky = (kx + 1) % 3;
  const d = [dx, dy, dz];
  if (d[kz] < 0) { const t = kx; kx = ky; ky = t; }
  return { d, kx, ky, kz, sx: d[kx] / d[kz], sy: d[ky] / d[kz], sz: 1 / d[kz], inv: [1 / dx, 1 / dy, 1 / dz] };
}

// Sign of the perturbed edge function cross(P, Q) (2D, ray origin at (0,0)).
function _edgeSign(px, py, qx, qy) {
  const c = px * qy - py * qx;          // exactly antisymmetric in P<->Q
  if (c > 0) return 1;
  if (c < 0) return -1;
  const dy = py - qy;                   // symbolic shift of the origin by (eps, eps^2)
  if (dy > 0) return 1;
  if (dy < 0) return -1;
  const dx = qx - px;
  if (dx > 0) return 1;
  if (dx < 0) return -1;
  return 0;                             // projected edge is a single point
}

// Returns the ray parameter t (> 0) where the ray crosses triangle t, or false if it does not.
function _triCrossT(pos, idx, t, O, r) {
  const { kx, ky, kz, sx, sy, sz } = r;
  const ia = idx[t * 3] * 3, ib = idx[t * 3 + 1] * 3, ic = idx[t * 3 + 2] * 3;
  const ax0 = pos[ia + kx] - O[kx], ay0 = pos[ia + ky] - O[ky], az0 = pos[ia + kz] - O[kz];
  const bx0 = pos[ib + kx] - O[kx], by0 = pos[ib + ky] - O[ky], bz0 = pos[ib + kz] - O[kz];
  const cx0 = pos[ic + kx] - O[kx], cy0 = pos[ic + ky] - O[ky], cz0 = pos[ic + kz] - O[kz];
  const Ax = ax0 - sx * az0, Ay = ay0 - sy * az0, Az = sz * az0;
  const Bx = bx0 - sx * bz0, By = by0 - sy * bz0, Bz = sz * bz0;
  const Cx = cx0 - sx * cz0, Cy = cy0 - sy * cz0, Cz = sz * cz0;
  const sU = _edgeSign(Bx, By, Cx, Cy), sV = _edgeSign(Cx, Cy, Ax, Ay), sW = _edgeSign(Ax, Ay, Bx, By);
  if (sU === 0 || sU !== sV || sV !== sW) return false;
  const U = Bx * Cy - By * Cx, V = Cx * Ay - Cy * Ax, W = Ax * By - Ay * Bx;
  const det = U + V + W;
  if (det === 0) return false;
  const tHit = (U * Az + V * Bz + W * Cz) / det;
  return tHit > 0 ? tHit : false;   // the hit must be in front of the origin
}

function _triCrossed(pos, idx, t, O, r) { return _triCrossT(pos, idx, t, O, r) !== false; }

function _rayHitsBox(nb, o, O, r, pad) {
  let tmin = -Infinity, tmax = Infinity;
  for (let k = 0; k < 3; k++) {
    const lo = nb[o + k] - pad, hi = nb[o + 3 + k] + pad, d = r.d[k];
    if (d === 0) { if (O[k] < lo || O[k] > hi) return false; }
    else {
      let t1 = (lo - O[k]) * r.inv[k], t2 = (hi - O[k]) * r.inv[k];
      if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return false;
    }
  }
  return tmax >= 0;
}

function _countCrossings(bvh, O, r) {
  const { positions: pos, indices: idx, triOrder, nodeBounds: nb, nodeInfo: ni } = bvh;
  const pad = bvh.tol.distance;
  let count = 0, sp = 1;
  _rayStack[0] = 0;
  while (sp > 0) {
    const n = _rayStack[--sp];
    if (!_rayHitsBox(nb, n * 6, O, r, pad)) continue;
    const o = n * 3;
    if (ni[o + 2] === 1) {
      const end = ni[o] + ni[o + 1];
      for (let k = ni[o]; k < end; k++) if (_triCrossed(pos, idx, triOrder[k], O, r)) count++;
    } else {
      _rayStack[sp++] = ni[o]; _rayStack[sp++] = ni[o + 1];
    }
  }
  return count;
}

/** Diagnostic/test helper. origin and direction are [x,y,z]; the direction need not be normalised. */
export function rayCrossings(bvh, origin, direction) {
  if (!Array.isArray(origin) || origin.length !== 3 || !origin.every(Number.isFinite)) {
    throw new Error('rayCrossings: origin must be three finite numbers.');
  }
  if (!Array.isArray(direction) || direction.length !== 3) throw new Error('rayCrossings: direction must be [x, y, z].');
  return _countCrossings(bvh, origin, _makeRay(direction[0], direction[1], direction[2]));
}

// ═══════════════════════════════════════════════════════════════════════════
// 2c. Sign classifiers (pluggable) and the evaluator
// ═══════════════════════════════════════════════════════════════════════════

const _normalize = (v) => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
export const DEFAULT_RAY_DIRECTIONS = [
  [0.6049, 0.3817, 0.6988], [-0.4413, 0.8219, 0.3604], [0.2871, -0.5530, 0.7821],
  [-0.7102, -0.3105, -0.6326], [0.1493, 0.9017, -0.4046], [0.7783, -0.4521, -0.4330],
  [-0.3358, -0.2047, 0.9189],
].map(_normalize);

/**
 * Sign classifier interface (what a generalized-winding-number classifier must also provide):
 *   { name: string, classify(x, y, z, ctx) -> { status: 'inside'|'outside'|'ambiguous', contested: boolean, votes } }
 * ctx = { bvh, tol, nearest, stats }.
 *
 * Ray parity: `firstPass` rays first; unanimous = done. Otherwise all rays are cast and the answer is
 * accepted only if at least `minAgreement` of them agree (marked contested); else 'ambiguous'.
 * The result is a classification, not a proof that the mesh is a valid solid.
 */
export function createRayParityClassifier(options = {}) {
  const raw = options.directions || DEFAULT_RAY_DIRECTIONS;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('createRayParityClassifier: directions must be a non-empty array.');
  raw.forEach((d, i) => {
    if (!Array.isArray(d) || d.length !== 3) throw new Error(`createRayParityClassifier: directions[${i}] must be [x, y, z].`);
  });
  const dirs = raw.map(d => _makeRay(d[0], d[1], d[2]));          // throws on zero / non-finite
  const firstPass = options.firstPass ?? 3;
  if (!Number.isInteger(firstPass) || firstPass < 1) throw new Error('createRayParityClassifier: firstPass must be an integer >= 1.');
  const minAgreement = options.minAgreement ?? 6 / 7;
  if (!(Number.isFinite(minAgreement) && minAgreement > 0.5 && minAgreement <= 1)) {
    throw new Error('createRayParityClassifier: minAgreement must be a number in (0.5, 1].');
  }
  const first = Math.min(firstPass, dirs.length);
  const O = [0, 0, 0];
  return {
    name: 'rayParity',
    classify(x, y, z, ctx) {
      O[0] = x; O[1] = y; O[2] = z;
      let inside = 0, outside = 0, cast = 0;
      const vote = (i) => { cast++; (_countCrossings(ctx.bvh, O, dirs[i]) % 2 === 1) ? inside++ : outside++; };
      for (let i = 0; i < first; i++) vote(i);
      if (inside === 0 || outside === 0) {
        if (ctx.stats) ctx.stats.raysCast += cast;
        return { status: inside > 0 ? 'inside' : 'outside', contested: false, votes: { inside, outside } };
      }
      for (let i = first; i < dirs.length; i++) vote(i);
      if (ctx.stats) ctx.stats.raysCast += cast;
      const total = inside + outside, majority = Math.max(inside, outside);
      const votes = { inside, outside };
      if (majority / total >= minAgreement) {
        return { status: inside > outside ? 'inside' : 'outside', contested: true, votes };
      }
      return { status: 'ambiguous', contested: true, votes };
    },
  };
}

/**
 * @param {object} source  an imported geometry ({mesh}) or a bare mesh ({positions, indices})
 * @param {object} [options]
 * @param {object} [options.signClassifier]  default: ray parity
 * @param {'outside'|'inside'|'throw'|'nan'} [options.ambiguousPolicy='outside']
 *     what distance() returns when the sign cannot be decided. Always counted in stats.ambiguous.
 * @param {'throw'|'nan'} [options.onInvalidQuery='throw']  what to do with a non-finite query point
 * @param {number} [options.surfaceTol]  points closer than this to the surface return 0
 *     (default: the mesh's distance tolerance, see meshTolerances)
 *
 * Query points need finite x and y. z may be omitted (a 2D slice at z = 0) but must be finite if given.
 */
export function createMeshDistanceEvaluator(source, options = {}) {
  const mesh = source.mesh || source;
  const bvh = getMeshBVH(mesh);
  const bb = bvh.bounds;
  const tol = options.surfaceTol ?? bvh.tol.distance;
  const classifier = options.signClassifier || createRayParityClassifier(options.rayParity || {});
  const policy = options.ambiguousPolicy || 'outside';
  if (!['outside', 'inside', 'throw', 'nan'].includes(policy)) {
    throw new Error(`createMeshDistanceEvaluator: unknown ambiguousPolicy '${policy}'.`);
  }
  const invalidPolicy = options.onInvalidQuery || 'throw';
  if (!['throw', 'nan'].includes(invalidPolicy)) {
    throw new Error(`createMeshDistanceEvaluator: unknown onInvalidQuery '${invalidPolicy}'.`);
  }
  const stats = { queries: 0, surface: 0, quickOutside: 0, ambiguous: 0, contested: 0, invalid: 0, raysCast: 0 };
  const near = {};

  function query(p) {
    const valid = p && Number.isFinite(p.x) && Number.isFinite(p.y) && (p.z === undefined || Number.isFinite(p.z));
    if (!valid) {
      stats.invalid++;
      if (invalidPolicy === 'nan') {
        return { distance: NaN, unsignedDistance: NaN, status: 'invalid', triangle: -1, closestPoint: null, contested: false, votes: null };
      }
      throw new TypeError(`MeshDistance: query point needs finite x and y (z finite or omitted); got ${JSON.stringify(p)}.`);
    }
    const x = p.x, y = p.y, z = p.z === undefined ? 0 : p.z;
    stats.queries++;
    // 1-2. nearest triangle and unsigned distance
    const nr = nearestTriangle(bvh, x, y, z, near);
    const unsigned = Math.sqrt(nr.dist2);
    const base = { unsignedDistance: unsigned, triangle: nr.triangle, closestPoint: { x: nr.x, y: nr.y, z: nr.z } };

    if (unsigned <= tol) {
      stats.surface++;
      return { ...base, distance: 0, status: 'surface', contested: false, votes: null };
    }
    // Outside the bounding box is outside any closed mesh: no rays needed.
    if (x < bb.min[0] - tol || x > bb.max[0] + tol || y < bb.min[1] - tol || y > bb.max[1] + tol ||
        z < bb.min[2] - tol || z > bb.max[2] + tol) {
      stats.quickOutside++;
      return { ...base, distance: unsigned, status: 'outside', contested: false, votes: null };
    }
    // 3. sign
    const cls = classifier.classify(x, y, z, { bvh, tol, nearest: nr, stats });
    if (cls.contested && cls.status !== 'ambiguous') stats.contested++;
    if (cls.status === 'inside') return { ...base, distance: -unsigned, status: 'inside', contested: cls.contested, votes: cls.votes };
    if (cls.status === 'outside') return { ...base, distance: unsigned, status: 'outside', contested: cls.contested, votes: cls.votes };

    stats.ambiguous++;
    if (policy === 'throw') {
      throw new Error(`MeshDistance: inside/outside is ambiguous at (${x}, ${y}, ${z}) (votes ${JSON.stringify(cls.votes)}). ` +
        `The mesh may be open or self-intersecting near here.`);
    }
    const d = policy === 'nan' ? NaN : (policy === 'inside' ? -unsigned : unsigned);
    return { ...base, distance: d, status: 'ambiguous', contested: true, votes: cls.votes };
  }

  return { query, distance: (p) => query(p).distance, stats, bvh, bounds: bb, classifierName: classifier.name };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. Self-intersection detection
// ═══════════════════════════════════════════════════════════════════════════
//
// DEFINITION (also stored in the state and shown in the report):
//   Triangles that share no vertex count as intersecting if they touch at all (overlap, cross, or merely
//   contact). Triangles that share a vertex or an edge count only if they overlap beyond what they share.
//
// For every triangle, the BVH finds triangles whose boxes overlap (cheap, no exact tests), and each pair is
// then tested exactly, one pair at a time, with the budget checked before every pair. Pair types:
//   - sharing no vertex:  full triangle/triangle test (Moller)
//   - sharing 1 vertex:   coplanar -> do their wedges at the vertex overlap?
//                         otherwise -> does an opposite edge pierce the other triangle?
//   - sharing an edge:    only a fold-back (coplanar, same side) counts
//   - sharing 3 vertices: duplicate triangle (either winding)

export const SELF_INTERSECTION_DEFINITION =
  'Triangles that share no vertex count as intersecting if they touch at all; triangles that share a vertex ' +
  'or an edge count only if they overlap beyond what they share. Zero-area triangles are skipped (and counted).';

const _sub = (o, a, b) => { o[0] = a[0] - b[0]; o[1] = a[1] - b[1]; o[2] = a[2] - b[2]; return o; };
const _cross = (o, a, b) => {
  const x = a[1] * b[2] - a[2] * b[1], y = a[2] * b[0] - a[0] * b[2], z = a[0] * b[1] - a[1] * b[0];
  o[0] = x; o[1] = y; o[2] = z; return o;
};
const _dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const _len = (a) => Math.hypot(a[0], a[1], a[2]);

const A0 = new Float64Array(3), A1 = new Float64Array(3), A2 = new Float64Array(3);
const B0 = new Float64Array(3), B1 = new Float64Array(3), B2 = new Float64Array(3);
const _t1 = new Float64Array(3), _t2 = new Float64Array(3), _t3 = new Float64Array(3), _t4 = new Float64Array(3);
const _N1 = new Float64Array(3), _N2 = new Float64Array(3), _D = new Float64Array(3);

function _orient2(ax, ay, bx, by, cx, cy) { return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax); }
function _onSeg2(ax, ay, bx, by, px, py) {
  return Math.min(ax, bx) <= px && px <= Math.max(ax, bx) && Math.min(ay, by) <= py && py <= Math.max(ay, by);
}
function _segSeg2(p1x, p1y, p2x, p2y, q1x, q1y, q2x, q2y) {
  const d1 = _orient2(q1x, q1y, q2x, q2y, p1x, p1y), d2 = _orient2(q1x, q1y, q2x, q2y, p2x, p2y);
  const d3 = _orient2(p1x, p1y, p2x, p2y, q1x, q1y), d4 = _orient2(p1x, p1y, p2x, p2y, q2x, q2y);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  if (d1 === 0 && _onSeg2(q1x, q1y, q2x, q2y, p1x, p1y)) return true;
  if (d2 === 0 && _onSeg2(q1x, q1y, q2x, q2y, p2x, p2y)) return true;
  if (d3 === 0 && _onSeg2(p1x, p1y, p2x, p2y, q1x, q1y)) return true;
  if (d4 === 0 && _onSeg2(p1x, p1y, p2x, p2y, q2x, q2y)) return true;
  return false;
}
function _pointInTri2(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = _orient2(ax, ay, bx, by, px, py), d2 = _orient2(bx, by, cx, cy, px, py), d3 = _orient2(cx, cy, ax, ay, px, py);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

// Triangles lying in one plane: do they overlap (touching counts)?
function _coplanarTriTri(N, V, U) {
  const ax = Math.abs(N[0]), ay = Math.abs(N[1]), az = Math.abs(N[2]);
  let i0, i1;
  if (ax >= ay && ax >= az) { i0 = 1; i1 = 2; } else if (ay >= az) { i0 = 0; i1 = 2; } else { i0 = 0; i1 = 1; }
  for (let a = 0; a < 3; a++) {
    const p = V[a], q = V[(a + 1) % 3];
    for (let b = 0; b < 3; b++) {
      const r = U[b], s = U[(b + 1) % 3];
      if (_segSeg2(p[i0], p[i1], q[i0], q[i1], r[i0], r[i1], s[i0], s[i1])) return true;
    }
  }
  return _pointInTri2(V[0][i0], V[0][i1], U[0][i0], U[0][i1], U[1][i0], U[1][i1], U[2][i0], U[2][i1]) ||
         _pointInTri2(U[0][i0], U[0][i1], V[0][i0], V[0][i1], V[1][i0], V[1][i1], V[2][i0], V[2][i1]);
}

// Moller's interval computation. Returns false if the triangle is coplanar with the other plane.
function _intervals(vv0, vv1, vv2, d0, d1, d2, out) {
  let A, B, C, X0, X1;
  if (d0 * d1 > 0) { A = vv2; B = (vv0 - vv2) * d2; C = (vv1 - vv2) * d2; X0 = d2 - d0; X1 = d2 - d1; }
  else if (d0 * d2 > 0) { A = vv1; B = (vv0 - vv1) * d1; C = (vv2 - vv1) * d1; X0 = d1 - d0; X1 = d1 - d2; }
  else if (d1 * d2 > 0 || d0 !== 0) { A = vv0; B = (vv1 - vv0) * d0; C = (vv2 - vv0) * d0; X0 = d0 - d1; X1 = d0 - d2; }
  else if (d1 !== 0) { A = vv1; B = (vv0 - vv1) * d1; C = (vv2 - vv1) * d1; X0 = d1 - d0; X1 = d1 - d2; }
  else if (d2 !== 0) { A = vv2; B = (vv0 - vv2) * d2; C = (vv1 - vv2) * d2; X0 = d2 - d0; X1 = d2 - d1; }
  else return false;
  const t0 = A + B / X0, t1 = A + C / X1;
  out[0] = Math.min(t0, t1); out[1] = Math.max(t0, t1);
  return true;
}
const _iv1 = [0, 0], _iv2 = [0, 0];

// Triangles V and U with no shared vertex. eps is the DISTANCE tolerance.
function _triTriIntersect(V0, V1, V2, U0, U1, U2, eps) {
  _sub(_t1, U1, U0); _sub(_t2, U2, U0); _cross(_N2, _t1, _t2);
  const n2 = _len(_N2);
  _sub(_t1, V1, V0); _sub(_t2, V2, V0); _cross(_N1, _t1, _t2);
  const n1 = _len(_N1);
  if (n1 === 0 || n2 === 0) return false;           // degenerate triangle: reported by validation, not here

  const snap = (d) => (Math.abs(d) < eps ? 0 : d);
  const d2 = -_dot(_N2, U0);
  const dv0 = snap((_dot(_N2, V0) + d2) / n2), dv1 = snap((_dot(_N2, V1) + d2) / n2), dv2 = snap((_dot(_N2, V2) + d2) / n2);
  if (dv0 * dv1 > 0 && dv0 * dv2 > 0) return false; // V entirely on one side of U's plane
  const d1 = -_dot(_N1, V0);
  const du0 = snap((_dot(_N1, U0) + d1) / n1), du1 = snap((_dot(_N1, U1) + d1) / n1), du2 = snap((_dot(_N1, U2) + d1) / n1);
  if (du0 * du1 > 0 && du0 * du2 > 0) return false;

  if ((dv0 === 0 && dv1 === 0 && dv2 === 0) || (du0 === 0 && du1 === 0 && du2 === 0)) {
    return _coplanarTriTri(_N1, [V0, V1, V2], [U0, U1, U2]);
  }
  _cross(_D, _N1, _N2);
  let index = 0, max = Math.abs(_D[0]);
  if (Math.abs(_D[1]) > max) { max = Math.abs(_D[1]); index = 1; }
  if (Math.abs(_D[2]) > max) { index = 2; }
  if (!_intervals(V0[index], V1[index], V2[index], dv0, dv1, dv2, _iv1)) return _coplanarTriTri(_N1, [V0, V1, V2], [U0, U1, U2]);
  if (!_intervals(U0[index], U1[index], U2[index], du0, du1, du2, _iv2)) return _coplanarTriTri(_N1, [V0, V1, V2], [U0, U1, U2]);
  return !(_iv1[1] < _iv2[0] || _iv2[1] < _iv1[0]);
}

// Segment PQ against triangle ABC (inclusive). Parallel segments return false: coplanar
// cases are handled before this is called.
function _segTri(P, Q, A, B, C) {
  const dir = _sub(_t1, Q, P), e1 = _sub(_t2, B, A), e2 = _sub(_t3, C, A);
  const h = _cross(_t4, dir, e2);
  const a = _dot(e1, h);
  if (Math.abs(a) <= PARALLEL_TOL * _len(dir) * _len(e1) * _len(e2)) return false;
  const f = 1 / a, s = [P[0] - A[0], P[1] - A[1], P[2] - A[2]];
  const u = f * _dot(s, h);
  if (u < -BARY_TOL || u > 1 + BARY_TOL) return false;
  const q = _cross([0, 0, 0], s, e1);
  const v = f * _dot(dir, q);
  if (v < -BARY_TOL || u + v > 1 + BARY_TOL) return false;
  const t = f * _dot(e2, q);
  return t >= -BARY_TOL && t <= 1 + BARY_TOL;
}

// Two triangles sharing the edge uv, with third vertices p and q: they overlap only if folded back flat.
function _sharedEdgeOverlap(u, v, p, q, eps) {
  const E = _sub([0, 0, 0], v, u), P = _sub([0, 0, 0], p, u), Q = _sub([0, 0, 0], q, u);
  const NP = _cross([0, 0, 0], E, P), NQ = _cross([0, 0, 0], E, Q);
  const lp = _len(NP), lq = _len(NQ);
  if (lp === 0 || lq === 0) return false;
  if (Math.abs(_dot(Q, NP)) / lp > eps) return false;   // not coplanar: they form an ordinary crease
  return _dot(NP, NQ) > 0;                              // same side of the shared edge = overlap
}

// Coplanar triangles sharing one vertex s: do their angular wedges at s overlap?
function _wedgeOverlap(s, a1, a2, b1, b2, N) {
  const nrm = (p) => { const v = _sub([0, 0, 0], p, s); const l = _len(v); return [v[0] / l, v[1] / l, v[2] / l]; };
  let u1 = nrm(a1), u2 = nrm(a2), w1 = nrm(b1), w2 = nrm(b2);
  if (_dot(_cross([0, 0, 0], u1, u2), N) < 0) { const t = u1; u1 = u2; u2 = t; }
  if (_dot(_cross([0, 0, 0], w1, w2), N) < 0) { const t = w1; w1 = w2; w2 = t; }
  const inside = (a, b, x) => _dot(_cross([0, 0, 0], a, x), N) > ANGLE_TOL && _dot(_cross([0, 0, 0], x, b), N) > ANGLE_TOL;
  const parallel = (a, b) => _len(_cross([0, 0, 0], a, b)) < ANGLE_TOL && _dot(a, b) > 0;
  return inside(u1, u2, w1) || inside(u1, u2, w2) || inside(w1, w2, u1) || inside(w1, w2, u2) ||
         (parallel(u1, w1) && parallel(u2, w2));
}

function _sharedVertexIntersect(Av, Bv, ia, ib, eps) {
  const s = Av[ia], a1 = Av[(ia + 1) % 3], a2 = Av[(ia + 2) % 3];
  const b1 = Bv[(ib + 1) % 3], b2 = Bv[(ib + 2) % 3];
  const NA = _cross([0, 0, 0], _sub([0, 0, 0], a1, s), _sub([0, 0, 0], a2, s));
  const lA = _len(NA);
  if (lA === 0) return false;
  const d1 = Math.abs(_dot(_sub([0, 0, 0], b1, s), NA)) / lA, d2 = Math.abs(_dot(_sub([0, 0, 0], b2, s), NA)) / lA;
  if (d1 <= eps && d2 <= eps) return _wedgeOverlap(s, a1, a2, b1, b2, NA);
  return _segTri(a1, a2, s, b1, b2) || _segTri(b1, b2, s, a1, a2);
}

function _load(pos, idx, t, P0, P1, P2) {
  const Ps = [P0, P1, P2];
  for (let v = 0; v < 3; v++) {
    const p = idx[t * 3 + v] * 3;
    Ps[v][0] = pos[p]; Ps[v][1] = pos[p + 1]; Ps[v][2] = pos[p + 2];
  }
}

function _pairIntersects(pos, idx, i, j, eps) {
  // A triangle with a repeated vertex index (collapsed to a segment or point) has no area and cannot
  // intersect anything in the sense used here; counting its repeated indices as "shared vertices" would
  // give wrong answers or crash. Such triangles are skipped (and counted) by the stage that calls this.
  if (idx[i * 3] === idx[i * 3 + 1] || idx[i * 3 + 1] === idx[i * 3 + 2] || idx[i * 3] === idx[i * 3 + 2] ||
      idx[j * 3] === idx[j * 3 + 1] || idx[j * 3 + 1] === idx[j * 3 + 2] || idx[j * 3] === idx[j * 3 + 2]) return false;
  const sa = [], sb = [];
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) if (idx[i * 3 + a] === idx[j * 3 + b]) { sa.push(a); sb.push(b); }
  if (sa.length >= 3) return true;                  // duplicate triangle (either winding)
  _load(pos, idx, i, A0, A1, A2); _load(pos, idx, j, B0, B1, B2);
  const Av = [A0, A1, A2], Bv = [B0, B1, B2];
  if (sa.length === 2) return _sharedEdgeOverlap(Av[sa[0]], Av[sa[1]], Av[3 - sa[0] - sa[1]], Bv[3 - sb[0] - sb[1]], eps);
  if (sa.length === 1) return _sharedVertexIntersect(Av, Bv, sa[0], sb[0], eps);
  return _triTriIntersect(A0, A1, A2, B0, B1, B2, eps);
}

/** Diagnostic/test helper: classify one triangle pair of a mesh (indices i and j) with the mesh's tolerance. */
export function trianglePairIntersects(mesh, i, j) {
  const eps = meshTolerances(computeBounds(mesh.positions)).distance;
  return _pairIntersects(mesh.positions, mesh.indices, i, j, eps);
}

const _ovStack = new Int32Array(256);
function _forEachOverlap(bvh, mnx, mny, mnz, mxx, mxy, mxz, fn) {
  const { nodeBounds: nb, nodeInfo: ni, triOrder } = bvh;
  let sp = 1;
  _ovStack[0] = 0;
  while (sp > 0) {
    const n = _ovStack[--sp], o6 = n * 6;
    if (nb[o6] > mxx || nb[o6 + 3] < mnx || nb[o6 + 1] > mxy || nb[o6 + 4] < mny || nb[o6 + 2] > mxz || nb[o6 + 5] < mnz) continue;
    const o = n * 3;
    if (ni[o + 2] === 1) {
      const end = ni[o] + ni[o + 1];
      for (let k = ni[o]; k < end; k++) fn(triOrder[k]);
    } else { _ovStack[sp++] = ni[o]; _ovStack[sp++] = ni[o + 1]; }
  }
}

/**
 * Starts the self-intersection stage. It runs in time slices (default 12 ms) so the page stays responsive,
 * is resumable at pair level (a slice ends mid-triangle if the time is up), and updates
 * geometry.validation.selfIntersection live. It still runs on the main thread; a Web Worker is a later step.
 *
 * State fields (what the UI should show):
 *   status        'running' | 'completed' | 'incomplete' | 'cancelled'
 *   checked       true once started
 *   completed     true only if EVERY triangle was examined
 *   detected      true  = at least one intersection found (even if the check did not finish)
 *                 false = completed with none found (the only "clean" answer)
 *                 null  = unknown (not completed, nothing found so far)
 *   intersectionCount, pairs (first 200 triangle-index pairs), progress 0..1, pairTests, reason, definition
 *
 * @param {object} geometry  an imported geometry ({mesh, validation?})
 * @param {object} [options]
 * @param {boolean} [options.thorough=false]  no pair-test budget at all (overrides maxPairTests)
 * @param {number}  [options.maxPairTests=20000000]  stop (status 'incomplete') when this many pairs have been tested
 * @param {number}  [options.maxFindings=1000]       stop (status 'incomplete', detected true) at this many intersecting pairs
 * @param {number}  [options.timeSliceMs=12]
 * @param {function} [options.onProgress]  called with the state after every slice and at the end
 * @param {function} [options.yieldFn]     default: setTimeout 0
 * @returns {{promise: Promise<object>, cancel: function, state: object}}
 */
export function startSelfIntersectionCheck(geometry, options = {}) {
  const { thorough = false, maxFindings = 1000, timeSliceMs = 12, onProgress = null, yieldFn = null } = options;
  const maxPairTests = thorough ? Infinity : (options.maxPairTests ?? 20000000);
  const bvh = getMeshBVH(geometry.mesh);
  const { positions: pos, indices: idx, triOrder, triCount: nF } = bvh;
  const eps = bvh.tol.distance;

  // Zero-area triangles (repeated vertex index, or area below the same threshold the import validator uses)
  // are skipped: a ray cannot cross them and they have no area to overlap. They are counted in the state.
  const areaTol = Math.max(bvh.bounds.diagonal * bvh.bounds.diagonal * 1e-12, 1e-300);
  const degenerate = new Uint8Array(nF);
  let degenerateCount = 0;
  for (let t = 0; t < nF; t++) {
    const ia = idx[t * 3], ib = idx[t * 3 + 1], ic = idx[t * 3 + 2];
    let zero = ia === ib || ib === ic || ia === ic;
    if (!zero) {
      const a = ia * 3, b = ib * 3, c = ic * 3;
      const abx = pos[b] - pos[a], aby = pos[b + 1] - pos[a + 1], abz = pos[b + 2] - pos[a + 2];
      const acx = pos[c] - pos[a], acy = pos[c + 1] - pos[a + 1], acz = pos[c + 2] - pos[a + 2];
      const cx = aby * acz - abz * acy, cy = abz * acx - abx * acz, cz = abx * acy - aby * acx;
      zero = 0.5 * Math.sqrt(cx * cx + cy * cy + cz * cz) < areaTol;
    }
    if (zero) { degenerate[t] = 1; degenerateCount++; }
  }

  const state = {
    status: 'running', checked: true, completed: false, detected: null, intersectionCount: 0, pairs: [],
    trianglesExamined: 0, totalTriangles: nF, pairTests: 0, progress: 0, thorough, elapsedMs: 0, reason: null,
    definition: SELF_INTERSECTION_DEFINITION, degenerateSkipped: degenerateCount,
  };
  (geometry.validation || (geometry.validation = {})).selfIntersection = state;
  const ctrl = { cancelled: false };
  const yielder = yieldFn || (() => new Promise(r => setTimeout(r, 0)));

  const promise = (async () => {
    const t0 = _now();
    const cand = [];
    let cpos = 0, cur = -1, k = 0, stopReason = null, finished = false;

    // Cheap step: list the triangles (with a larger index) whose boxes overlap triangle i.
    const collect = (i) => {
      cand.length = 0; cpos = 0;
      let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
      for (let v = 0; v < 3; v++) {
        const p = idx[i * 3 + v] * 3;
        if (pos[p] < mnx) mnx = pos[p]; if (pos[p] > mxx) mxx = pos[p];
        if (pos[p + 1] < mny) mny = pos[p + 1]; if (pos[p + 1] > mxy) mxy = pos[p + 1];
        if (pos[p + 2] < mnz) mnz = pos[p + 2]; if (pos[p + 2] > mxz) mxz = pos[p + 2];
      }
      _forEachOverlap(bvh, mnx - eps, mny - eps, mnz - eps, mxx + eps, mxy + eps, mxz + eps, (j) => { if (j > i && !degenerate[j]) cand.push(j); });
    };

    while (!finished && !stopReason && !ctrl.cancelled) {
      const sliceEnd = _now() + timeSliceMs;
      let ticks = 0, sliceDone = false;
      while (!sliceDone && !stopReason) {
        if (cur === -1) {
          if (k >= nF) { finished = true; break; }
          cur = triOrder[k++];
          if (degenerate[cur]) { state.trianglesExamined++; cur = -1; continue; }   // zero-area: skipped and counted
          collect(cur);
        }
        while (cpos < cand.length) {
          // The budget is checked BEFORE every exact pair test, so pairTests never exceeds maxPairTests.
          if (state.pairTests >= maxPairTests) { stopReason = `pair-test budget of ${maxPairTests} reached`; break; }
          const j = cand[cpos++];
          state.pairTests++;
          if (_pairIntersects(pos, idx, cur, j, eps)) {
            state.intersectionCount++;
            if (state.pairs.length < 200) state.pairs.push([cur, j]);
            if (state.intersectionCount >= maxFindings) { stopReason = `stopped after finding ${state.intersectionCount} intersecting pair(s)`; break; }
          }
          if ((++ticks & 31) === 0 && _now() >= sliceEnd) { sliceDone = true; break; }
        }
        if (stopReason) break;
        if (cpos >= cand.length) {                 // current triangle fully tested
          state.trianglesExamined++;
          cur = -1;
          if ((++ticks & 31) === 0 && _now() >= sliceEnd) sliceDone = true;
        }
      }
      state.progress = state.trianglesExamined / nF;
      state.elapsedMs = _now() - t0;
      if (onProgress) onProgress(state);
      if (!finished && !stopReason && !ctrl.cancelled) await yielder();
    }

    state.elapsedMs = _now() - t0;
    if (finished && !stopReason) {
      state.status = 'completed'; state.completed = true; state.progress = 1;
      state.detected = state.intersectionCount > 0;
    } else {
      state.status = stopReason ? 'incomplete' : 'cancelled';
      state.completed = false;
      state.detected = state.intersectionCount > 0 ? true : null;
      state.reason = stopReason || 'cancelled before every triangle was examined';
    }
    if (onProgress) onProgress(state);
    return state;
  })();

  return { promise, cancel: () => { ctrl.cancelled = true; }, state };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. Baked distance volume (the GPU path)
// ═══════════════════════════════════════════════════════════════════════════
//
// WebGL1 cannot loop over a big mesh and has no 3D textures, so the mesh is baked once into a signed-distance volume
// stored as a 2D atlas texture.
//
// LATTICE   nx*ny*nz points, point (i,j,k) at origin + (i,j,k)*cell. The origin is the mesh bounds minus `pad` cells
//           (pad = rangeCells + 1), so the surface is always strictly inside and the boundary is far from it.
// VALUES    signed distance (negative inside), clamped to +-range where range = rangeCells*cell ("the band").
//           Exact inside the band; beyond it only the sign and the clamp are meaningful.
// ENCODING  16 bits per point in an RGBA8 texel: R = high byte, G = low byte, B = 0, A = 255.
//           q = round((d/range*0.5 + 0.5) * 65535). Works on every WebGL1 device (no float-texture extension).
//           Step = 2*range/65535; zero is stored with a bias of +1.5e-5*range (negligible).
// ATLAS     slice k (the z index) is a nx*ny tile at tile position (k % tilesX, floor(k / tilesX)).
// LOOKUP    trilinear from 8 texel reads. Outside the lattice box the value is range + distance-to-box, which is a true
//           LOWER BOUND on the distance to the surface (the surface is at least `pad` cells inside the box), so sphere
//           tracing can never step through it, and no texture reads are needed there.
// BAKE      occupancy of cells near triangles -> dilate by the band -> inside/outside from ONE axis-aligned ray per
//           lattice row (crossing parity, same robust edge/vertex rule as the classifier) -> exact BVH distances only
//           inside the band. Time-sliced, cancellable, with progress.

function _collectCrossings(bvh, O, r, out) {
  const { positions: pos, indices: idx, triOrder, nodeBounds: nb, nodeInfo: ni } = bvh;
  const pad = bvh.tol.distance;
  let sp = 1;
  _rayStack[0] = 0;
  while (sp > 0) {
    const n = _rayStack[--sp];
    if (!_rayHitsBox(nb, n * 6, O, r, pad)) continue;
    const o = n * 3;
    if (ni[o + 2] === 1) {
      const end = ni[o] + ni[o + 1];
      for (let k = ni[o]; k < end; k++) { const t = _triCrossT(pos, idx, triOrder[k], O, r); if (t !== false) out.push(t); }
    } else { _rayStack[sp++] = ni[o]; _rayStack[sp++] = ni[o + 1]; }
  }
}

/**
 * Picks the lattice and atlas layout. If the atlas would exceed maxTextureSize, the resolution is reduced (by 10% steps)
 * until it fits; the result records resolutionRequested and resolutionUsed.
 */
export function chooseVolumeLayout(bounds, options = {}) {
  const rangeCells = Math.max(1, Math.round(options.rangeCells ?? 4));
  const maxTexture = options.maxTextureSize ?? 4096;
  const requested = Math.max(8, Math.round(options.resolution ?? 160));
  const maxSize = Math.max(bounds.size[0], bounds.size[1], bounds.size[2]);
  if (!(maxSize > 0)) throw new Error('chooseVolumeLayout: the mesh has no extent.');
  const pad = rangeCells + 1;
  let res = requested;
  for (;;) {
    const cell = maxSize / res;
    const nx = Math.ceil(bounds.size[0] / cell) + 2 * pad + 1;
    const ny = Math.ceil(bounds.size[1] / cell) + 2 * pad + 1;
    const nz = Math.ceil(bounds.size[2] / cell) + 2 * pad + 1;
    let best = null;
    for (let tx = 1; tx <= nz; tx++) {
      const ty = Math.ceil(nz / tx), W = tx * nx, H = ty * ny, m = Math.max(W, H);
      if (!best || m < best.m) best = { tx, ty, W, H, m };
    }
    if (best.W <= maxTexture && best.H <= maxTexture) {
      return {
        nx, ny, nz, cell, rangeCells, range: rangeCells * cell, pad,
        origin: [bounds.min[0] - pad * cell, bounds.min[1] - pad * cell, bounds.min[2] - pad * cell],
        tilesX: best.tx, tilesY: best.ty, width: best.W, height: best.H,
        resolutionRequested: requested, resolutionUsed: res,
      };
    }
    const next = Math.floor(res * 0.9);
    if (next < 8 || next === res) throw new Error(`chooseVolumeLayout: cannot fit a distance volume into a ${maxTexture}x${maxTexture} texture.`);
    res = next;
  }
}

/**
 * Bakes a mesh into a distance volume (see the section header for the format). Runs in time slices.
 * @param {object} source  an imported geometry ({mesh}) or a bare mesh
 * @param {object} [options]
 * @param {number} [options.resolution=160]    cells along the longest side of the mesh
 * @param {number} [options.rangeCells=4]      band half-width in cells
 * @param {number} [options.maxTextureSize=4096]
 * @param {number} [options.timeSliceMs=12]
 * @param {function} [options.onProgress]      called with the state after every slice
 * @param {function} [options.yieldFn]         default: setTimeout 0
 * @returns {{promise: Promise<object|null>, cancel: function, state: object}}
 *   The promise resolves to the volume, or to null if cancelled, and rejects on failure.
 *   state: { status: 'running'|'completed'|'cancelled'|'failed', phase, progress 0..1, reason, elapsedMs, bandPoints, layout }
 */
export function bakeMeshVolume(source, options = {}) {
  const mesh = source.mesh || source;
  const bvh = getMeshBVH(mesh);
  const layout = chooseVolumeLayout(bvh.bounds, options);
  const { nx, ny, nz, cell, range, rangeCells, origin, tilesX, tilesY, width, height } = layout;
  const ox = origin[0], oy = origin[1], oz = origin[2];
  const { positions: pos, indices: idx, triCount: nF } = bvh;
  const N = nx * ny * nz;
  const state = { status: 'running', phase: 'occupancy', progress: 0, reason: null, elapsedMs: 0, bandPoints: 0, layout };
  const ctrl = { cancelled: false };
  const yielder = options.yieldFn || (() => new Promise(r => setTimeout(r, 0)));
  const sliceMs = options.timeSliceMs ?? 12;
  const onProgress = options.onProgress || null;

  const promise = (async () => {
    const t0 = _now();
    let sliceEnd = t0 + sliceMs;
    const tick = async () => {
      if (_now() < sliceEnd) return ctrl.cancelled;
      state.elapsedMs = _now() - t0;
      if (onProgress) onProgress(state);
      await yielder();
      sliceEnd = _now() + sliceMs;
      return ctrl.cancelled;
    };
    const cancelled = () => {
      state.status = 'cancelled'; state.reason = 'cancelled before the bake finished'; state.elapsedMs = _now() - t0;
      if (onProgress) onProgress(state);
      return null;
    };
    try {
      // A. Occupancy: lattice points inside each triangle's bounding box (rounded outward by one cell).
      let occ = new Uint8Array(N);
      for (let t = 0; t < nF; t++) {
        let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
        for (let v = 0; v < 3; v++) {
          const p = idx[t * 3 + v] * 3;
          if (pos[p] < mnx) mnx = pos[p]; if (pos[p] > mxx) mxx = pos[p];
          if (pos[p + 1] < mny) mny = pos[p + 1]; if (pos[p + 1] > mxy) mxy = pos[p + 1];
          if (pos[p + 2] < mnz) mnz = pos[p + 2]; if (pos[p + 2] > mxz) mxz = pos[p + 2];
        }
        const i0 = Math.max(0, Math.floor((mnx - ox) / cell)), i1 = Math.min(nx - 1, Math.ceil((mxx - ox) / cell));
        const j0 = Math.max(0, Math.floor((mny - oy) / cell)), j1 = Math.min(ny - 1, Math.ceil((mxy - oy) / cell));
        const k0 = Math.max(0, Math.floor((mnz - oz) / cell)), k1 = Math.min(nz - 1, Math.ceil((mxz - oz) / cell));
        for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) {
          const base = nx * (j + ny * k);
          for (let i = i0; i <= i1; i++) occ[base + i] = 1;
        }
        if ((t & 255) === 255) { state.progress = 0.10 * t / nF; if (await tick()) return cancelled(); }
      }

      // B. Dilate by rangeCells+1 in every axis (separable box dilation): a point outside this set is farther than `range`
      //    from every triangle, so its distance can be stored as the clamp value without asking the BVH.
      state.phase = 'dilate'; state.progress = 0.10;
      const R = rangeCells + 1;
      const dims = [nx, ny, nz], strides = [1, nx, nx * ny];
      for (let axis = 0; axis < 3; axis++) {
        const dst = new Uint8Array(N);
        const len = dims[axis], st = strides[axis], a1 = (axis + 1) % 3, a2 = (axis + 2) % 3;
        for (let q = 0; q < dims[a2]; q++) for (let p = 0; p < dims[a1]; p++) {
          const base = p * strides[a1] + q * strides[a2];
          let cnt = 0;
          for (let i = 0; i <= Math.min(R, len - 1); i++) cnt += occ[base + i * st];
          for (let i = 0; i < len; i++) {
            dst[base + i * st] = cnt > 0 ? 1 : 0;
            const add = i + R + 1, rem = i - R;
            if (add < len) cnt += occ[base + add * st];
            if (rem >= 0) cnt -= occ[base + rem * st];
          }
        }
        occ = dst;
        state.progress = 0.10 + 0.05 * (axis + 1) / 3;
        if (await tick()) return cancelled();
      }

      // C. Inside/outside: one +x ray per lattice row, from just outside the lattice. The parity of the crossings
      //    before a point decides its sign (same edge/vertex rule as the classifier; cavities come out outside).
      state.phase = 'sign';
      const parity = new Uint8Array(N);
      const O = [ox - cell, 0, 0], ray = _makeRay(1, 0, 0), ts = [];
      for (let k = 0; k < nz; k++) {
        O[2] = oz + k * cell;
        for (let j = 0; j < ny; j++) {
          O[1] = oy + j * cell;
          ts.length = 0;
          _collectCrossings(bvh, O, ray, ts);
          ts.sort((a, b) => a - b);
          let p = 0;
          const base = nx * (j + ny * k);
          for (let i = 0; i < nx; i++) {
            const tpos = (i + 1) * cell;                       // distance from the ray origin to lattice point i
            while (p < ts.length && ts[p] < tpos) p++;
            parity[base + i] = p & 1;
          }
        }
        state.progress = 0.15 + 0.25 * (k + 1) / nz;
        if (await tick()) return cancelled();
      }

      // D. Distances: exact inside the band, the clamp value elsewhere. Packed straight into the atlas.
      state.phase = 'band';
      const data = new Uint8Array(width * height * 4);
      const cap2 = range * range * 1.000001;
      const near = {};
      let band = 0;
      for (let k = 0; k < nz; k++) {
        const z = oz + k * cell, tileX = (k % tilesX) * nx, tileY = Math.floor(k / tilesX) * ny;
        for (let j = 0; j < ny; j++) {
          const y = oy + j * cell, rowBase = nx * (j + ny * k), atlasRow = ((tileY + j) * width + tileX) * 4;
          for (let i = 0; i < nx; i++) {
            let d = range;
            if (occ[rowBase + i]) {
              nearestTriangle(bvh, ox + i * cell, y, z, near, cap2);
              if (near.triangle !== -1) d = Math.min(Math.sqrt(near.dist2), range);
              band++;
            }
            if (parity[rowBase + i]) d = -d;
            let v = d / range * 0.5 + 0.5;
            v = v < 0 ? 0 : v > 1 ? 1 : v;
            const q = Math.round(v * 65535), o = atlasRow + i * 4;
            data[o] = q >> 8; data[o + 1] = q & 255; data[o + 3] = 255;
          }
          if (await tick()) return cancelled();
        }
        state.progress = 0.40 + 0.60 * (k + 1) / nz;
      }

      state.phase = 'done'; state.progress = 1; state.status = 'completed'; state.bandPoints = band; state.elapsedMs = _now() - t0;
      if (onProgress) onProgress(state);
      return {
        kind: 'volume', version: 1, nx, ny, nz, origin: [ox, oy, oz], cell, range, rangeCells, tilesX, tilesY, width, height, data,
        params: { resolutionRequested: layout.resolutionRequested, resolutionUsed: layout.resolutionUsed, rangeCells },
        stats: { bandPoints: band, elapsedMs: state.elapsedMs },
      };
    } catch (e) {
      state.status = 'failed'; state.reason = e.message;
      throw e;
    }
  })();

  return { promise, cancel: () => { ctrl.cancelled = true; }, state };
}

/** The value stored at one lattice point (undoes the 16-bit packing). Used by tests and CPU-side checks. */
export function volumeLatticeValue(vol, i, j, k) {
  const tx = k % vol.tilesX, ty = Math.floor(k / vol.tilesX);
  const o = ((ty * vol.ny + j) * vol.width + tx * vol.nx + i) * 4;
  const q = vol.data[o] * 256 + vol.data[o + 1];
  return ((q / 65535) * 2 - 1) * vol.range;
}

/** CPU reference of exactly what the shader does: trilinear inside the lattice box, range + box distance outside. */
export function sampleVolume(vol, x, y, z) {
  const gx = (x - vol.origin[0]) / vol.cell, gy = (y - vol.origin[1]) / vol.cell, gz = (z - vol.origin[2]) / vol.cell;
  const cx = Math.min(Math.max(gx, 0), vol.nx - 1), cy = Math.min(Math.max(gy, 0), vol.ny - 1), cz = Math.min(Math.max(gz, 0), vol.nz - 1);
  const outside = Math.hypot(gx - cx, gy - cy, gz - cz) * vol.cell;
  if (outside > 0) return vol.range + outside;
  const fx = Math.min(Math.floor(cx), vol.nx - 2), fy = Math.min(Math.floor(cy), vol.ny - 2), fz = Math.min(Math.floor(cz), vol.nz - 2);
  const tx = cx - fx, ty = cy - fy, tz = cz - fz;
  const v = (i, j, k) => volumeLatticeValue(vol, fx + i, fy + j, fz + k);
  const lerp = (a, b, t) => a + (b - a) * t;
  return lerp(
    lerp(lerp(v(0, 0, 0), v(1, 0, 0), tx), lerp(v(0, 1, 0), v(1, 1, 0), tx), ty),
    lerp(lerp(v(0, 0, 1), v(1, 0, 1), tx), lerp(v(0, 1, 1), v(1, 1, 1), tx), ty), tz);
}