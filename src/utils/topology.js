// src/utils/topology.js
//
// ── Purpose ──────────────────────────────────────────────────────────────────
// Isoline's compact, reusable module for discrete topological analysis and
// topology-aware sampling. Named topology.js (not meshTopology.js) because
// its responsibility extends beyond triangle meshes to contours, graphs, and
// future sampled representations — see the Public API sections below.
//
// ── Abstraction boundary ─────────────────────────────────────────────────────
// Every function here operates on plain geometric data — triangle/vertex
// arrays, point loops, {nodes,adjacency} graphs, or an sdfFn: point=>number —
// and nothing else. No node-graph awareness, no rendering, no UI, no
// persistence, no graph compilation, no symmetry inference. Keep it that way;
// see the Scope Boundary note at the end of this file.
//
// ── Design conventions shared with differentialGeometry.js / surfaceGraph.js
//   - Explicit tolerances everywhere a geometric comparison is made — never
//     a silently baked-in epsilon.
//   - Combinatorial quantities (vertex/edge/face counts, Euler characteristic,
//     b1) are exact integers. Derived/conditional quantities (genus, outward
//     orientation) are computed ONLY when their preconditions hold, and are
//     `null` — never a guessed number — otherwise.
//   - Expensive per-point analysis (narrow-neck detection) is soft-budgeted
//     and capped, exactly like frameField.js's densification pass and
//     surfaceGraph.js's graph growth — this is bake/debug-time analysis,
//     never a per-frame or per-pixel operation.
// ─────────────────────────────────────────────────────────────────────────────

import {
  computeLocalFrame,
  computeShapeOperator2x2,
  snapToNearestSurface,
  raymarchToSurface,
  fibonacciSphereSamples,
  epsilonForScale,
} from './differentialGeometry.js';
import { buildSurfaceGraph, dijkstraGeodesic } from './surfaceGraph.js';

// ═══════════════════════════════════════════════════════════════════════════
// ── Shared combinatorial primitives ──────────────────────────────────────────
// Small, composable building blocks — union-find, edge incidence, vertex
// adjacency — used by the mesh/contour/graph sections below and exported
// for reuse by future modules (crystallography.js, HSEG) that will likely
// need the same primitives without duplicating them.
// ═══════════════════════════════════════════════════════════════════════════

class _UnionFind {
  constructor(n) {
    this.parent = new Int32Array(n);
    this.rank = new Int8Array(n);
    for (let i = 0; i < n; i++) this.parent[i] = i;
  }
  find(x) {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]]; // path halving
      x = this.parent[x];
    }
    return x;
  }
  union(a, b) {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra] < this.rank[rb]) this.parent[ra] = rb;
    else if (this.rank[ra] > this.rank[rb]) this.parent[rb] = ra;
    else { this.parent[rb] = ra; this.rank[ra]++; }
  }
  countComponents() {
    const roots = new Set();
    for (let i = 0; i < this.parent.length; i++) roots.add(this.find(i));
    return roots.size;
  }
  /** root => array of member indices. */
  componentsMap() {
    const map = new Map();
    for (let i = 0; i < this.parent.length; i++) {
      const r = this.find(i);
      if (!map.has(r)) map.set(r, []);
      map.get(r).push(i);
    }
    return map;
  }
}

/**
 * Path-compressed union-find over `n` elements — exported for reuse
 * outside this module. Returns a plain object, not a class instance, to
 * match this module's functional style; construct fresh per use (cheap).
 */
export function createUnionFind(n) {
  const uf = new _UnionFind(n);
  return {
    find: (x) => uf.find(x),
    union: (a, b) => uf.union(a, b),
    countComponents: () => uf.countComponents(),
    componentsMap: () => uf.componentsMap(),
  };
}

/**
 * Build an undirected-edge => [{faceIndex, from, to}] incidence map from an
 * indexed face list. `from`/`to` preserve the face's own winding direction
 * for that edge — required for orientation-consistency checks (two
 * occurrences of the same undirected edge should point opposite ways on a
 * consistently-wound manifold).
 */
function _buildEdgeIncidence(faces) {
  const edgeMap = new Map();
  faces.forEach((face, faceIndex) => {
    for (let k = 0; k < face.length; k++) {
      const a = face[k];
      const b = face[(k + 1) % face.length];
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      if (!edgeMap.has(key)) edgeMap.set(key, []);
      edgeMap.get(key).push({ faceIndex, from: a, to: b });
    }
  });
  return edgeMap;
}

/**
 * Weld near-coincident points within `tolerance` into a deduplicated vertex
 * list, via a tolerance-sized spatial hash with a 3×3×3 neighbor-cell
 * search (so two points landing in adjacent cells due to a boundary are
 * still found). Returns the welded vertex array plus a per-input-point
 * index into it.
 */
function _weldVertices(points, tolerance) {
  const cellSize = Math.max(tolerance, 1e-9);
  const grid = new Map(); // "ix,iy,iz" -> [{x,y,z,weldedIndex}]
  const weldedVerts = [];
  const indexMap = new Int32Array(points.length);
  const cellKey = (ix, iy, iz) => `${ix},${iy},${iz}`;

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const ix = Math.round(p.x / cellSize);
    const iy = Math.round(p.y / cellSize);
    const iz = Math.round(p.z / cellSize);

    let foundIdx = -1;
    outer:
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = grid.get(cellKey(ix+dx, iy+dy, iz+dz));
          if (!bucket) continue;
          for (const entry of bucket) {
            const ddx = entry.x-p.x, ddy = entry.y-p.y, ddz = entry.z-p.z;
            if (ddx*ddx + ddy*ddy + ddz*ddz <= tolerance*tolerance) {
              foundIdx = entry.weldedIndex;
              break outer;
            }
          }
        }
      }
    }

    if (foundIdx === -1) {
      foundIdx = weldedVerts.length;
      weldedVerts.push({ x: p.x, y: p.y, z: p.z });
      const key = cellKey(ix, iy, iz);
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push({ x: p.x, y: p.y, z: p.z, weldedIndex: foundIdx });
    }
    indexMap[i] = foundIdx;
  }

  return { vertices: weldedVerts, indexMap };
}

function _extractTrianglePoints(tri) {
  if (Array.isArray(tri) && tri.length === 3) return tri;
  if (tri && tri.a && tri.b && tri.c) return [tri.a, tri.b, tri.c];
  if (tri && tri.p0 && tri.p1 && tri.p2) return [tri.p0, tri.p1, tri.p2];
  if (tri && tri.v0 && tri.v1 && tri.v2) return [tri.v0, tri.v1, tri.v2];
  if (tri && Array.isArray(tri.vertices) && tri.vertices.length === 3) return tri.vertices;
  return null;
}

/**
 * Normalize any of the mesh shapes this codebase actually produces
 * (marchingCubes.js's flat triangle-soup array, or an already-indexed
 * {vertices,faces} mesh) into the one indexed form every function below
 * operates on. Accepts a few common per-triangle property namings
 * defensively, since there isn't a single sole producer pinning down the
 * exact shape.
 */
function _toIndexedMesh(mesh, tolerance) {
  if (mesh && Array.isArray(mesh.vertices) && Array.isArray(mesh.faces)) {
    // Bounds check: a malformed face index here would otherwise surface
    // as an opaque "Cannot read properties of undefined (reading 'x')"
    // deep inside whichever analysis function runs first, rather than a
    // clear message at the actual entry point.
    mesh.faces.forEach((face, fi) => {
      face.forEach(vi => {
        if (!Number.isInteger(vi) || vi < 0 || vi >= mesh.vertices.length) {
          throw new Error(`topology.js: face ${fi} references invalid vertex index ${vi} (vertex count: ${mesh.vertices.length}).`);
        }
      });
    });
    // NOTE — returned by reference, not cloned: callers passing an
    // already-indexed {vertices,faces} mesh get the SAME array objects
    // back out. Harmless today (nothing in this file mutates `vertices`;
    // orientOutward only ever reorders indices within a freshly-copied
    // `faces` array), but worth knowing before assuming independence
    // from the input mesh.
    return { vertices: mesh.vertices, faces: mesh.faces };
  }

  const triangleArray = Array.isArray(mesh) ? mesh
    : Array.isArray(mesh?.triangles) ? mesh.triangles
    : null;
  if (!triangleArray) {
    throw new Error('topology.js: unrecognized mesh input — expected {vertices,faces}, a flat triangle array, or {triangles:[...]}.');
  }

  const rawPoints = [];
  const triIndices = [];
  triangleArray.forEach(tri => {
    const pts = _extractTrianglePoints(tri);
    if (!pts) return; // skip anything unrecognized rather than throw mid-mesh
    const base = rawPoints.length;
    rawPoints.push(pts[0], pts[1], pts[2]);
    triIndices.push([base, base + 1, base + 2]);
  });

  const { vertices, indexMap } = _weldVertices(rawPoints, tolerance);
  const faces = triIndices.map(([a, b, c]) => [indexMap[a], indexMap[b], indexMap[c]]);
  return { vertices, faces };
}

// ═══════════════════════════════════════════════════════════════════════════
// ── Mesh ──────────────────────────────────────────────────────────────────
// NOTE: despite _buildEdgeIncidence and the non-manifold-vertex detector
// being written generically for n-gon faces, this section is TRIANGLE-ONLY
// in practice — _eulerDataForComponent's sibling logic, _findDegenerateFaces,
// and orientOutward all destructure a face as exactly [ia, ib, ic]. Every
// real producer in this codebase (marchingCubes.js) emits triangles only, so
// this has never been a live bug — flagged so a future quad/n-gon producer
// doesn't assume more generality than actually exists here.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Detect vertices whose surrounding faces do NOT form a single connected
 * "fan" — the classic non-manifold-vertex defect (two cones touching at
 * one point, invisible to any edge-degree check since every individual
 * edge there is still used by exactly 2 faces). O(faces * average face
 * degree), not O(vertices * total mesh edges) — built directly from each
 * vertex's own incident faces, never by rescanning the whole mesh per
 * vertex.
 */
function _findNonManifoldVertices(faces) {
  const facesAtVertex = new Map();
  faces.forEach((face, fi) => {
    face.forEach(vi => {
      if (!facesAtVertex.has(vi)) facesAtVertex.set(vi, []);
      facesAtVertex.get(vi).push(fi);
    });
  });

  const nonManifoldVertices = [];

  facesAtVertex.forEach((faceIndices, vi) => {
    if (faceIndices.length <= 1) return;

    const localEdgeFaces = new Map();
    faceIndices.forEach(fi => {
      const face = faces[fi];
      for (let k = 0; k < face.length; k++) {
        const a = face[k], b = face[(k+1) % face.length];
        if (a !== vi && b !== vi) continue; // only this vertex's own edges matter for its own link
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        if (!localEdgeFaces.has(key)) localEdgeFaces.set(key, []);
        localEdgeFaces.get(key).push(fi);
      }
    });

    const uf = new _UnionFind(faceIndices.length);
    const faceIndexOf = new Map(faceIndices.map((fi, idx) => [fi, idx]));
    localEdgeFaces.forEach(fis => {
      for (let i = 1; i < fis.length; i++) {
        uf.union(faceIndexOf.get(fis[0]), faceIndexOf.get(fis[i]));
      }
    });

    const roots = new Set(faceIndices.map((_, idx) => uf.find(idx)));
    if (roots.size > 1) nonManifoldVertices.push(vi);
  });

  return nonManifoldVertices;
}

/** Zero-area (collinear or repeated-vertex) triangles, within tolerance. */
function _findDegenerateFaces(vertices, faces, areaTolerance) {
  const degenerate = [];
  faces.forEach((face, fi) => {
    if (new Set(face).size < face.length) { degenerate.push(fi); return; }
    const [ia, ib, ic] = face; // degeneracy check is triangle-specific — input is always triangulated here
    const a = vertices[ia], b = vertices[ib], c = vertices[ic];
    const abx=b.x-a.x, aby=b.y-a.y, abz=b.z-a.z;
    const acx=c.x-a.x, acy=c.y-a.y, acz=c.z-a.z;
    const cx = aby*acz - abz*acy, cy = abz*acx - abx*acz, cz = abx*acy - aby*acx;
    const areaSq = (cx*cx + cy*cy + cz*cz) / 4;
    if (areaSq < areaTolerance*areaTolerance) degenerate.push(fi);
  });
  return degenerate;
}

function _checkOrientationConsistencyIndexed(edgeIncidence) {
  const inconsistentEdges = [];
  edgeIncidence.forEach((occurrences, key) => {
    if (occurrences.length !== 2) return; // only a 2-manifold edge has a directional convention to check
    const [o1, o2] = occurrences;
    const consistent = (o1.from === o2.to && o1.to === o2.from);
    if (!consistent) inconsistentEdges.push(key);
  });
  return { consistent: inconsistentEdges.length === 0, inconsistentEdges };
}

function _eulerDataForComponent(faces, component) {
  const V = component.vertexIndices.length;
  const F = component.faceIndices.length;
  const edgeSet = new Set();
  component.faceIndices.forEach(fi => {
    const face = faces[fi];
    for (let k = 0; k < face.length; k++) {
      const a = face[k], b = face[(k+1) % face.length];
      edgeSet.add(a < b ? `${a},${b}` : `${b},${a}`);
    }
  });
  const E = edgeSet.size;
  return { V, E, F, chi: V - E + F };
}

/**
 * Connected components of a mesh, under VERTEX connectivity (any two
 * vertices sharing a face edge are in the same component — and, by
 * transitivity through a shared vertex, a "bowtie" mesh is reported as
 * ONE component even though it is non-manifold there; use
 * analyzeMeshTopology / _findNonManifoldVertices to detect that defect
 * separately, rather than having component-counting silently split on it).
 */
export function findConnectedComponents(mesh, opts = {}) {
  const { tolerance = 1e-5 } = opts;
  const { vertices, faces } = _toIndexedMesh(mesh, tolerance);

  const uf = new _UnionFind(vertices.length);
  faces.forEach(face => {
    for (let k = 0; k < face.length; k++) {
      uf.union(face[k], face[(k+1) % face.length]);
    }
  });

  const rootToFaces = new Map();
  faces.forEach((face, fi) => {
    const root = uf.find(face[0]);
    if (!rootToFaces.has(root)) rootToFaces.set(root, []);
    rootToFaces.get(root).push(fi);
  });

  return [...rootToFaces.values()].map(faceIndices => {
    const vertexSet = new Set();
    faceIndices.forEach(fi => faces[fi].forEach(vi => vertexSet.add(vi)));
    return { faceIndices, vertexIndices: [...vertexSet] };
  });
}

/**
 * Whether every undirected edge, on the two-occurrence subset, is wound
 * consistently — the same undirected edge should be traversed in OPPOSITE
 * directions by its two incident faces on a properly-oriented manifold.
 */
export function checkOrientationConsistency(mesh, opts = {}) {
  const { tolerance = 1e-5 } = opts;
  const { faces } = _toIndexedMesh(mesh, tolerance);
  return _checkOrientationConsistencyIndexed(_buildEdgeIncidence(faces));
}

/**
 * Full topological analysis of a mesh — the primary entry point for this
 * section. See the module header for the genus/manifold conventions this
 * follows: combinatorial facts are always exact; genus is `null` wherever
 * its preconditions (closed + manifold + orientation-consistent) don't
 * hold for that component.
 *
 * @param {*} mesh   {vertices,faces} indexed mesh, a flat triangle array,
 *   or {triangles:[...]} — see _toIndexedMesh.
 * @param {object} [opts]
 * @param {number} [opts.tolerance=1e-5]      Vertex-welding distance.
 * @param {number} [opts.areaTolerance=1e-9]  Degenerate-face area floor.
 */
export function analyzeMeshTopology(mesh, opts = {}) {
  const { tolerance = 1e-5, areaTolerance = 1e-9 } = opts;
  const { vertices, faces } = _toIndexedMesh(mesh, tolerance);

  const edgeIncidence = _buildEdgeIncidence(faces);
  const boundaryEdges = [];
  const nonManifoldEdges = [];
  edgeIncidence.forEach((occurrences, key) => {
    if (occurrences.length === 1) boundaryEdges.push(key);
    else if (occurrences.length > 2) nonManifoldEdges.push(key);
  });

  const nonManifoldVertices = _findNonManifoldVertices(faces);
  const nonManifoldVertexSet = new Set(nonManifoldVertices);
  const degenerateFaces = _findDegenerateFaces(vertices, faces, areaTolerance);

  const manifold = nonManifoldEdges.length === 0 && nonManifoldVertices.length === 0;
  const watertight = manifold && boundaryEdges.length === 0;
  const orientation = _checkOrientationConsistencyIndexed(edgeIncidence);

  const components = findConnectedComponents({ vertices, faces }, { tolerance });
  const globalEuler = vertices.length - edgeIncidence.size + faces.length;

  const perComponent = components.map(component => {
    const { V, E, F, chi } = _eulerDataForComponent(faces, component);

    let compManifold = true, compBoundary = false, compOriented = true;
    const seenEdges = new Set();
    component.faceIndices.forEach(fi => {
      const face = faces[fi];
      for (let k = 0; k < face.length; k++) {
        const a = face[k], b = face[(k+1) % face.length];
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        if (seenEdges.has(key)) continue;
        seenEdges.add(key);
        const occ = edgeIncidence.get(key) || [];
        if (occ.length === 1) compBoundary = true;
        else if (occ.length > 2) compManifold = false;
        else if (occ.length === 2 && !(occ[0].from === occ[1].to && occ[0].to === occ[1].from)) {
          compOriented = false;
        }
      }
    });
    const compHasNonManifoldVertex = component.vertexIndices.some(vi => nonManifoldVertexSet.has(vi));

    // Genus is only mathematically well-defined for a CLOSED, MANIFOLD,
    // ORIENTATION-CONSISTENT component — see module header. Never guessed
    // otherwise.
    const genusDefined = compManifold && !compBoundary && compOriented && !compHasNonManifoldVertex;
    const genus = genusDefined ? (2 - chi) / 2 : null;

    return {
      vertexCount: V, edgeCount: E, faceCount: F,
      eulerCharacteristic: chi,
      closed: !compBoundary,
      manifold: compManifold,
      orientationConsistent: compOriented,
      genus,
    };
  });

  const overallGenus = (perComponent.length === 1 && perComponent[0].genus !== null)
    ? perComponent[0].genus
    : null; // multi-component meshes: see components[] for per-component genus instead

  return {
    vertexCount: vertices.length,
    faceCount: faces.length,
    edgeCount: edgeIncidence.size,
    eulerCharacteristic: globalEuler,
    connectedComponentCount: components.length,
    components: perComponent,
    boundaryEdgeCount: boundaryEdges.length,
    boundaryEdges,
    nonManifoldEdgeCount: nonManifoldEdges.length,
    nonManifoldEdges,
    nonManifoldVertexCount: nonManifoldVertices.length,
    nonManifoldVertices,
    degenerateFaceCount: degenerateFaces.length,
    degenerateFaces,
    manifold,
    watertight,
    orientationConsistent: orientation.consistent,
    orientationInconsistentEdges: orientation.inconsistentEdges,
    genus: overallGenus,
  };
}

/** Convenience wrapper — recomputes the full analysis. Call
 * analyzeMeshTopology() directly instead if you need more than one field
 * back, to avoid paying for the analysis twice. */
export function isManifold(mesh, opts = {}) {
  return analyzeMeshTopology(mesh, opts).manifold;
}

/** Convenience wrapper — see isManifold's note on repeated calls. */
export function isWatertight(mesh, opts = {}) {
  return analyzeMeshTopology(mesh, opts).watertight;
}

/**
 * Reorient every closed, manifold, orientation-consistent connected
 * component so its faces wind outward (positive signed volume via the
 * divergence-theorem triangle sum), leaving the input untouched and
 * returning a new indexed mesh. Outward orientation is a genuinely
 * different property from mere orientation CONSISTENCY (see
 * checkOrientationConsistency) — a mesh can be perfectly consistently
 * wound while every face points inward.
 *
 * A component that is not closed (or not manifold/orientation-consistent)
 * has no defined "outward" — reported as `{oriented:false, reason}`
 * rather than guessed.
 */
export function orientOutward(mesh, opts = {}) {
  const { tolerance = 1e-5 } = opts;
  const { vertices, faces } = _toIndexedMesh(mesh, tolerance);
  const components = findConnectedComponents({ vertices, faces }, { tolerance });
  const outFaces = faces.map(f => [...f]);
  const report = [];

  components.forEach(component => {
    const localEdges = _buildEdgeIncidence(component.faceIndices.map(fi => faces[fi]));
    let closed = true;
    localEdges.forEach(occ => { if (occ.length !== 2) closed = false; });
    if (!closed) {
      report.push({
        faceIndices: component.faceIndices, oriented: false,
        reason: 'component is not closed (has boundary or non-manifold edges) — outward orientation is undefined',
      });
      return;
    }

    // PRECONDITION, previously missing: the single-global-signed-volume
    // flip below is only valid when this component is ALREADY wound
    // consistently one way or the other — "closed" alone does not imply
    // that. A closed mesh with some faces wound backward relative to
    // their neighbors would have this step flip EVERY face uniformly,
    // producing a different, still-wrong mesh with no error surfaced.
    // Gate on orientation consistency first, exactly like the !closed
    // check just above it.
    const orientationCheck = _checkOrientationConsistencyIndexed(localEdges);
    if (!orientationCheck.consistent) {
      report.push({
        faceIndices: component.faceIndices, oriented: false,
        reason: 'component is closed but not consistently oriented — orientOutward requires a consistently-wound input; run checkOrientationConsistency and fix winding first',
      });
      return;
    }

    let cx=0, cy=0, cz=0;
    component.vertexIndices.forEach(vi => { cx+=vertices[vi].x; cy+=vertices[vi].y; cz+=vertices[vi].z; });
    const cn = component.vertexIndices.length || 1;
    cx/=cn; cy/=cn; cz/=cn;

    let signedVolume = 0;
    component.faceIndices.forEach(fi => {
      const [ia, ib, ic] = faces[fi];
      const a = vertices[ia], b = vertices[ib], c = vertices[ic];
      const ax=a.x-cx, ay=a.y-cy, az=a.z-cz;
      const bx=b.x-cx, by=b.y-cy, bz=b.z-cz;
      const dx=c.x-cx, dy=c.y-cy, dz=c.z-cz;
      signedVolume += ax*(by*dz - bz*dy) + ay*(bz*dx - bx*dz) + az*(bx*dy - by*dx);
    });
    signedVolume /= 6;

    const needsFlip = signedVolume < 0;
    if (needsFlip) {
      component.faceIndices.forEach(fi => {
        const f = outFaces[fi];
        const tmp = f[1]; f[1] = f[2]; f[2] = tmp;
      });
    }
    report.push({ faceIndices: component.faceIndices, oriented: true, flipped: needsFlip, signedVolume: Math.abs(signedVolume) });
  });

  return { vertices, faces: outFaces, components: report };
}

// ═══════════════════════════════════════════════════════════════════════════
// ── Contours ──────────────────────────────────────────────────────────────
// Input: an array of loops, each an array of {x,y} points — the shape
// meshCreator.marchingSquares() already produces.
// ═══════════════════════════════════════════════════════════════════════════

function _loopSignedArea(loop) {
  let area = 0;
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i], b = loop[(i+1) % n];
    area += (a.x * b.y - b.x * a.y);
  }
  return area / 2;
}

function _pointInLoop(point, loop) {
  let inside = false;
  const n = loop.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = loop[i].x, yi = loop[i].y;
    const xj = loop[j].x, yj = loop[j].y;
    const intersects = ((yi > point.y) !== (yj > point.y)) &&
      (point.x < (xj - xi) * (point.y - yi) / (yj - yi) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

function _loopBBox(loop) {
  let minX=Infinity, minY=Infinity, maxX=-Infinity, maxY=-Infinity;
  for (const p of loop) {
    if (p.x<minX) minX=p.x; if (p.x>maxX) maxX=p.x;
    if (p.y<minY) minY=p.y; if (p.y>maxY) maxY=p.y;
  }
  return { minX, minY, maxX, maxY };
}

/** Cheap O(1) overlap test used to skip obviously-separated loop pairs
 * before paying for the O(points^2) point-by-point touching scan below. */
function _bboxesOverlap(a, b, pad) {
  return a.minX - pad <= b.maxX + pad && b.minX - pad <= a.maxX + pad &&
         a.minY - pad <= b.maxY + pad && b.minY - pad <= a.maxY + pad;
}

/**
 * Topology of a set of 2D contour loops: open/closed, degeneracy,
 * loop-to-loop connectivity (touching loops grouped together), and
 * containment-based nesting with the standard even-depth=outer/
 * odd-depth=hole convention. A loop's nesting is `null` (not guessed)
 * whenever it is open or degenerate, since containment has no reliable
 * meaning there.
 *
 * @param {Array<Array<{x,y}>>} loops
 * @param {object} [opts]
 * @param {number} [opts.tolerance=1e-5]
 */
export function analyzeContourTopology(loops, opts = {}) {
  const { tolerance = 1e-5, openLoopIndices = null } = opts;
  if (!Array.isArray(loops)) throw new Error('topology.js: analyzeContourTopology expects an array of loops.');

  // CORRECTED closure convention: meshCreator.marchingSquares() (this
  // module's actual producer) returns loops WITHOUT a repeated closing
  // point — the walk stops the instant it would revisit its own starting
  // segment, so the last point connects back to loop[0] IMPLICITLY,
  // exactly how _loopSignedArea/_pointInLoop already wrap via (i+1)%n.
  // The previous version required an EXPLICIT repeated first/last point
  // to call a loop closed — against this producer's real output that was
  // ALWAYS false, silently disabling the entire nesting/hole-detection
  // feature below (it's gated on `closed`).
  //
  // A loop is now closed by default. Pass its index in openLoopIndices
  // (a Set or array) for the one real exception — a contour deliberately
  // clipped at the scan-bounds edge — a fact only the CALLER can know,
  // since nothing in the point list itself distinguishes a clipped
  // contour from a closed one and this module has no visibility into
  // scan bounds.
  const openSet = openLoopIndices ? new Set(openLoopIndices) : null;

  const loopStats = loops.map((loop, li) => {
    const n = loop.length;
    const closed = n >= 3 && !(openSet && openSet.has(li));
    const signedArea = n >= 3 ? _loopSignedArea(loop) : 0;
    const degenerate = n < 3 || Math.abs(signedArea) <= tolerance * tolerance;
    return { loopIndex: li, pointCount: n, closed, degenerate, signedArea };
  });

  // Loop-to-loop connectivity — O(loops^2 * points^2), acceptable at the
  // contour counts a single marching-squares pass produces (this is a
  // bake/debug-time analysis, not per-pixel).
  const uf = new _UnionFind(loops.length);
  for (let i = 0; i < loops.length; i++) {
    for (let j = i + 1; j < loops.length; j++) {
      let touching = false;
      outer:
      for (const p of loops[i]) {
        for (const q of loops[j]) {
          if (Math.hypot(p.x - q.x, p.y - q.y) <= tolerance) { touching = true; break outer; }
        }
      }
      if (touching) uf.union(i, j);
    }
  }
  const connectivityGroups = [...uf.componentsMap().values()];

  // Nesting — two passes: first compute each loop's full containing set,
  // then derive "immediate parent" as the containing loop that is ITSELF
  // most deeply nested (the closest enclosing loop), not merely the first
  // one found.
  const containingSets = loopStats.map((stat, li) => {
    if (!stat.closed || stat.degenerate) return null;
    const testPoint = loops[li][0];
    const set = [];
    loopStats.forEach((other, oi) => {
      if (oi === li || !other.closed || other.degenerate) return;
      if (_pointInLoop(testPoint, loops[oi])) set.push(oi);
    });
    return set;
  });

  const nesting = loopStats.map((stat, li) => {
    const set = containingSets[li];
    if (set === null) return { loopIndex: li, depth: null, role: null, parent: null };
    const depth = set.length;
    let parent = null, bestDepth = -1;
    set.forEach(oi => {
      const oDepth = containingSets[oi] ? containingSets[oi].length : 0;
      if (oDepth > bestDepth) { bestDepth = oDepth; parent = oi; }
    });
    return { loopIndex: li, depth, role: depth % 2 === 0 ? 'outer' : 'hole', parent };
  });

  return { loopCount: loops.length, loops: loopStats, connectivityGroups, nesting };
}

// ═══════════════════════════════════════════════════════════════════════════
// ── Graphs ────────────────────────────────────────────────────────────────
// Input: {nodes, adjacency} — the exact shape surfaceGraph.js's
// buildSurfaceGraph() already produces (adjacency[i] = [[neighbor, weight], ...]).
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Vertex/edge/component counts, Euler characteristic (V - E, the GRAPH
 * definition — distinct from the mesh V-E+F used elsewhere in this file),
 * and cycle rank b1 = E - V + C, the graph's first Betti number. Must not
 * be conflated with mesh genus — see the module header and the HSEG/
 * Tiling docs' own note on this exact point.
 */
export function analyzeGraphTopology(graph) {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.adjacency)) {
    throw new Error('topology.js: analyzeGraphTopology expects {nodes, adjacency} — the same shape surfaceGraph.js produces.');
  }
  const V = graph.nodes.length;
  const uf = new _UnionFind(V);
  const edgeSet = new Set();
  graph.adjacency.forEach((neighbors, i) => {
    neighbors.forEach(([j]) => {
      uf.union(i, j);
      edgeSet.add(i < j ? `${i},${j}` : `${j},${i}`);
    });
  });
  const E = edgeSet.size;
  const C = uf.countComponents();

  return {
    vertexCount: V,
    edgeCount: E,
    connectedComponentCount: C,
    eulerCharacteristic: V - E,
    cycleRank: E - V + C, // b1
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ── Adaptive sampling ─────────────────────────────────────────────────────
// Operates directly on an sdfFn, not on an already-extracted mesh/contour —
// this is meant to guide WHERE to sample before/while extracting one.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Narrow-neck / pinch detection: for each candidate point, compare its
 * EUCLIDEAN distance to its nearest neighbor (among the candidate set)
 * against the GEODESIC (along-surface) distance between that same pair,
 * via surfaceGraph.js's existing graph-growth + Dijkstra machinery — a
 * genuinely different signal from curvature, deliberately not reinvented
 * here. A large gap (close in space, far along the surface) is exactly
 * what a narrow neck looks like.
 *
 * Soft-capped: only the `maxNeckQueries` candidates with the smallest
 * Euclidean nearest-neighbor distance actually pay for a geodesic query —
 * a point whose nearest neighbor is already far away cannot be in a
 * narrow neck regardless of geodesics, so ranking by that first before
 * capping loses nothing meaningful while bounding cost, exactly like
 * frameField.js's own densification-slot budgeting.
 */
function _computeNeckScores(sdfFn, points, opts) {
  const { eps, maxNeckQueries = 40, graphOptions = {} } = opts;
  const n = points.length;
  if (n < 2) return points.map(() => 0);

  const nearestDist = new Float64Array(n).fill(Infinity);
  const nearestIdx = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const d = Math.hypot(points[i].x-points[j].x, points[i].y-points[j].y, points[i].z-points[j].z);
      if (d < nearestDist[i]) { nearestDist[i] = d; nearestIdx[i] = j; }
    }
  }

  const candidateOrder = [...Array(n).keys()]
    .filter(i => isFinite(nearestDist[i]))
    .sort((a, b) => nearestDist[a] - nearestDist[b])
    .slice(0, maxNeckQueries);

  const scores = points.map(() => 0);
  candidateOrder.forEach(i => {
    const j = nearestIdx[i];
    if (j < 0) return;
    // Default graph-growth budget, ADAPTIVELY sized off this pair's own
    // Euclidean separation — previously unset, meaning every call fell
    // through to buildSurfaceGraph's own generic defaults (radius=1.5,
    // maxNodes=200, timeBudgetMs=12) regardless of how close or far apart
    // the actual query points were. Mirrors the sizing discipline the
    // existing curvature-flood call site already uses (see
    // SceneManager.bakeCurvatureFloodMaskForNode's radius/maxNodes/
    // timeBudgetMs choices) rather than trusting a one-size-fits-all
    // default: too small a radius silently fails to connect the two
    // points at all (a failed geodesic query just scores 0 —
    // indistinguishable from "no neck here" without this), too large
    // wastes the time budget on irrelevant graph growth. Caller-supplied
    // graphOptions keys still win over these per-point defaults.
    const defaultGraphOptions = {
      radius: Math.max(nearestDist[i] * 5, 0.05),
      maxNodes: 150,
      timeBudgetMs: 15,
    };
    const graph = buildSurfaceGraph(sdfFn, [points[i], points[j]], { eps, ...defaultGraphOptions, ...graphOptions });
    if (graph.seedIndices.length < 2) return;
    const geo = dijkstraGeodesic(graph, [graph.seedIndices[0]]);
    const geoDist = geo[graph.seedIndices[1]];
    if (!isFinite(geoDist)) return;
    scores[i] = Math.max(0, geoDist - nearestDist[i]);
  });

  return scores;
}

/**
 * Per-point sampling weight combining curvature magnitude (Tier 1 shape
 * operator, same math frameField.js's own densification already uses —
 * no new curvature computation) and narrow-neck proximity. Both terms are
 * independently normalized to [0,1] against their own max before
 * combining, so neither dominates purely from unit differences.
 *
 * @param {Function} sdfFn
 * @param {Array<{x,y,z}>} points  Candidate points already ON (or very
 *   near) the surface — this function does not raymarch to find them;
 *   see sampleTopologyAware for the end-to-end convenience wrapper.
 */
export function computeAdaptiveSamplingWeights(sdfFn, points, opts = {}) {
  const { eps = 0.001, curvatureWeight = 1.0, neckWeight = 1.0, neckSearchOptions = {} } = opts;

  const curvatureScores = points.map(p => {
    const frame = computeLocalFrame(sdfFn, p, eps);
    if (!frame) return 0;
    const { Sxx, Sxy, Syy } = computeShapeOperator2x2(sdfFn, p, frame, eps);
    return Math.sqrt(Sxx*Sxx + Syy*Syy + 2*Sxy*Sxy); // magnitude metric — matches computeCurvatureInterestMap's own default
  });

  const neckScores = neckWeight > 0
    ? _computeNeckScores(sdfFn, points, { eps, ...neckSearchOptions })
    : points.map(() => 0);

  const normalize = (arr) => {
    const max = arr.reduce((m, v) => Math.max(m, v), 0);
    return max > 1e-9 ? arr.map(v => v / max) : arr.map(() => 0);
  };
  const normCurv = normalize(curvatureScores);
  const normNeck = normalize(neckScores);

  return points.map((_, i) => curvatureWeight * normCurv[i] + neckWeight * normNeck[i]);
}

/**
 * End-to-end topology-aware surface sampling: an even Fibonacci-sphere
 * base pass (the same proven raymarch-inward pattern
 * computeCurvatureInterestMap and the Step B frame-field overlay already
 * use), then extra refinement samples placed in a ring around whichever
 * base samples scored highest via computeAdaptiveSamplingWeights.
 *
 * @param {Function} sdfFn
 * @param {{center:{x,y,z}, radius:number}} sphereBounds
 * @param {object} [opts]
 * @param {number} [opts.baseCount=32]
 * @param {number} [opts.maxRefinementSamples=32]
 * @param {number} [opts.refinementThreshold=0.5]  Fraction of max weight
 *   above which a base sample earns refinement.
 * @param {number} [opts.refinementRadius]  World units; defaults to
 *   radius * 0.15.
 */
export function sampleTopologyAware(sdfFn, sphereBounds, opts = {}) {
  const {
    baseCount = 32, maxRefinementSamples = 32, refinementThreshold = 0.5,
    refinementRadius = null, eps = 0.001, weightOptions = {},
  } = opts;
  const { center, radius } = sphereBounds || {};
  if (!center || !isFinite(radius) || radius <= 0) {
    throw new Error('topology.js: sampleTopologyAware requires sphereBounds = {center:{x,y,z}, radius}.');
  }

  const directions = fibonacciSphereSamples(baseCount);
  const marchEps = epsilonForScale(radius);
  const basePoints = [];
  directions.forEach(dir => {
    const origin = {
      x: center.x - dir.x * radius * 1.8,
      y: center.y - dir.y * radius * 1.8,
      z: center.z - dir.z * radius * 1.8,
    };
    const hit = raymarchToSurface(sdfFn, origin, dir, radius * 4, marchEps);
    if (hit) basePoints.push(hit);
  });

  if (basePoints.length === 0) return { basePoints: [], refinementPoints: [], weights: [] };

  const weights = computeAdaptiveSamplingWeights(sdfFn, basePoints, { eps, ...weightOptions });
  const maxWeight = weights.reduce((m, w) => Math.max(m, w), 0);
  const effectiveRefinementRadius = refinementRadius ?? radius * 0.15;
  const refinementPoints = [];

  if (maxWeight > 1e-9 && maxRefinementSamples > 0) {
    const ranked = basePoints
      .map((p, i) => ({ p, w: weights[i] }))
      .filter(({ w }) => w / maxWeight >= refinementThreshold)
      .sort((a, b) => b.w - a.w);

    const perPointBudget = Math.max(1, Math.floor(maxRefinementSamples / Math.max(ranked.length, 1)));
    let spent = 0;
    for (const { p } of ranked) {
      if (spent >= maxRefinementSamples) break;
      const frame = computeLocalFrame(sdfFn, p, eps);
      if (!frame) continue;
      const ringCount = Math.min(perPointBudget, maxRefinementSamples - spent);
      for (let k = 0; k < ringCount; k++) {
        const theta = (k / ringCount) * Math.PI * 2;
        const guess = {
          x: p.x + effectiveRefinementRadius * (Math.cos(theta)*frame.tangent.x + Math.sin(theta)*frame.bitangent.x),
          y: p.y + effectiveRefinementRadius * (Math.cos(theta)*frame.tangent.y + Math.sin(theta)*frame.bitangent.y),
          z: p.z + effectiveRefinementRadius * (Math.cos(theta)*frame.tangent.z + Math.sin(theta)*frame.bitangent.z),
        };
        refinementPoints.push(snapToNearestSurface(sdfFn, guess, 4, eps));
        spent++;
      }
    }
  }

  return { basePoints, refinementPoints, weights };
}

// ═══════════════════════════════════════════════════════════════════════════
// ── Scope boundary ────────────────────────────────────────────────────────
// This module stays one compact foundational geometry module: reliable
// topology and topology-informed sampling primitives for other Isoline
// systems to consume. It does not extract meshes/contours itself (that's
// marchingCubes.js / meshCreator.js's job), does not know about node
// graphs or the evaluator, and should not grow rendering, UI, persistence,
// or symmetry-inference logic — see crystallography.js (not yet built) for
// the latter.
// ═══════════════════════════════════════════════════════════════════════════