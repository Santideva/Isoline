// src/import/validateMesh.js
//
// Decides whether a welded mesh is acceptable. It never repairs geometry. The only
// change it may request is reversing a part's triangle winding, which does not move
// any point of the shape.
//
// TOPOLOGY POLICIES
//   'strict'   (default) Rejects anything that is not a clean manifold: edges shared by more than two
//              faces, pinch vertices, zero-area triangles. This is the original import contract.
//   'tolerant' Rejects only what can make distance or inside/outside WRONG; the rest become warnings.
//                blocking : open edges (holes), edges shared by an ODD number of faces (3, 5, ...),
//                           inconsistent winding, plus the shell checks below
//                advisory : edges shared by an EVEN number of faces (4, 6, ...), pinch vertices, zero-area triangles
//   Why this is sound: inside/outside is decided by counting how many times a ray crosses the surface. If every
//   edge belongs to an even number of triangles (the surface has no boundary in the mod-2 sense), that count's
//   parity is the same for every ray from a given point, so inside and outside are well defined even where the
//   surface is not a clean manifold. Pinch vertices change no crossing count. Zero-area triangles can never be
//   crossed and do not change any distance. An odd edge breaks the guarantee (the parity flips across a sheet),
//   so it is blocking.
//   The mesh is never modified in either policy. Zero-area triangles are left out of the TOPOLOGY ANALYSIS only
//   (so a collapsed triangle does not create phantom open edges); they stay in the mesh.
//
// INPUT CONTRACT (stated in every report): an accepted mesh passed the checks listed in
// checks.performed. Self-intersection is NOT checked here, so acceptance does not prove the mesh is a valid solid.

import { analyzeMeshTopology, findConnectedComponents } from '../utils/topology.js';

export const CHECKS_PERFORMED = [
  'finite coordinates', 'closed surface', 'manifold edges', 'manifold vertices',
  'no zero-area triangles', 'consistent winding', 'non-zero volume', 'shell nesting and orientation',
];
export const CHECKS_PERFORMED_TOLERANT = [
  'finite coordinates', 'closed surface', 'every edge shared by an even number of faces',
  'consistent winding', 'non-zero volume', 'shell nesting and orientation',
];
export const CHECKS_NOT_PERFORMED = ['self-intersection'];

export function computeBounds(positions) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = positions[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  return { min, max, size, diagonal: Math.hypot(size[0], size[1], size[2]) };
}

/**
 * Same triangles, opposite winding. Returns a new array.
 * @param {Uint32Array} indices
 * @param {Uint8Array|null} [faceMask]  if given, only triangles with mask[f] === 1 are flipped
 */
export function flipWinding(indices, faceMask = null) {
  const out = new Uint32Array(indices.length);
  for (let f = 0; f < indices.length; f += 3) {
    const flip = faceMask ? faceMask[f / 3] === 1 : true;
    out[f] = indices[f];
    out[f + 1] = flip ? indices[f + 2] : indices[f + 1];
    out[f + 2] = flip ? indices[f + 1] : indices[f + 2];
  }
  return out;
}

// Enclosed volume of one shell (divergence theorem), measured from `origin`
// to keep floating-point error small for models far from the origin.
function _shellVolume(positions, indices, faceIndices, origin) {
  let v = 0;
  for (const f of faceIndices) {
    const a = indices[f * 3] * 3, b = indices[f * 3 + 1] * 3, c = indices[f * 3 + 2] * 3;
    const ax = positions[a] - origin[0], ay = positions[a + 1] - origin[1], az = positions[a + 2] - origin[2];
    const bx = positions[b] - origin[0], by = positions[b + 1] - origin[1], bz = positions[b + 2] - origin[2];
    const cx = positions[c] - origin[0], cy = positions[c + 1] - origin[1], cz = positions[c + 2] - origin[2];
    v += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  return v / 6;
}

// ── Inside/outside test of a point against ONE shell, by counting ray crossings ──
// Five fixed, unrelated directions. An odd number of crossings means "inside".
// If the directions disagree (a ray grazed an edge), we report 'ambiguous' instead of guessing.
const _DIRS = [
  [0.6049, 0.3817, 0.6988], [-0.4413, 0.8219, 0.3604], [0.2871, -0.5530, 0.7821],
  [-0.7102, -0.3105, -0.6326], [0.1493, 0.9017, -0.4046],
].map(v => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; });

function _countCrossings(o, d, positions, indices, faceIndices, tEps) {
  let n = 0;
  for (const f of faceIndices) {
    const ia = indices[f * 3] * 3, ib = indices[f * 3 + 1] * 3, ic = indices[f * 3 + 2] * 3;
    const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
    const e1x = positions[ib] - ax, e1y = positions[ib + 1] - ay, e1z = positions[ib + 2] - az;
    const e2x = positions[ic] - ax, e2y = positions[ic + 1] - ay, e2z = positions[ic + 2] - az;
    // Moller-Trumbore ray/triangle test
    const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-30) continue;
    const inv = 1 / det;
    const tx = o[0] - ax, ty = o[1] - ay, tz = o[2] - az;
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv;
    if (v < 0 || u + v > 1) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t > tEps) n++;
  }
  return n;
}

function _classifyPoint(o, positions, indices, faceIndices, tEps) {
  let odd = 0;
  for (const d of _DIRS) if (_countCrossings(o, d, positions, indices, faceIndices, tEps) % 2 === 1) odd++;
  if (odd >= 4) return 'inside';
  if (odd <= 1) return 'outside';
  return 'ambiguous';
}

/**
 * @param {{positions: Float64Array, indices: Uint32Array}} mesh  welded mesh
 * @param {object} [options]
 * @param {'strict'|'tolerant'} [options.topologyPolicy='strict']
 * @returns {{ok, needsFlip, faceFlipMask, flippedComponents, errors, warnings, stats, checks, defects, policy, tolerantRetryPossible}}
 *   defects: { degenerateFaces?, nonManifoldEdgesEven?, nonManifoldEdgesOdd?, nonManifoldVertices? }, each
 *   { count, samples: [{x,y,z}] } with up to 5 sample locations in mesh coordinates.
 */
export function validateImportedMesh(mesh, options = {}) {
  const { maxTriangles = 2000000, warnTriangles = 500000, maxComponents = 256, topologyPolicy = 'strict' } = options;
  if (topologyPolicy !== 'strict' && topologyPolicy !== 'tolerant') {
    throw new Error(`validateImportedMesh: topologyPolicy must be 'strict' or 'tolerant' (got ${topologyPolicy}).`);
  }
  const tolerant = topologyPolicy === 'tolerant';
  const { positions, indices } = mesh;
  const errors = [], warnings = [], defects = {};
  const add = (list, code, message, count) =>
    list.push(count === undefined ? { code, message } : { code, message, count });

  const nV = positions.length / 3, nF = indices.length / 3;
  const bounds = computeBounds(positions);
  const stats = { vertices: nV, triangles: nF, bounds };
  const checks = { performed: tolerant ? CHECKS_PERFORMED_TOLERANT : CHECKS_PERFORMED, notPerformed: CHECKS_NOT_PERFORMED };
  const result = (extra = {}) => ({
    ok: errors.length === 0, needsFlip: false, faceFlipMask: null, flippedComponents: 0,
    errors, warnings, stats, checks, defects, policy: topologyPolicy, tolerantRetryPossible: false, ...extra,
  });

  if (nF === 0) { add(errors, 'no_triangles', 'The file contains no triangles.'); return result(); }
  if (nF > maxTriangles) {
    add(errors, 'too_large', `The mesh has ${nF} triangles; the V1 limit is ${maxTriangles}. Decimate it in your 3D app and re-export.`, nF);
    return result();
  }
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) {
      add(errors, 'non_finite', 'The mesh contains a non-finite coordinate (NaN or Infinity).');
      return result();
    }
  }
  if (nF > warnTriangles) {
    add(warnings, 'large_mesh', `The mesh has ${nF} triangles; analysis and baking will be slow.`, nF);
  }

  // ── Zero-area triangles: found directly, and left out of the topology analysis (they stay in the mesh) ──
  const diag = bounds.diagonal;
  const areaTol = Math.max(diag * diag * 1e-12, 1e-300);      // an AREA threshold
  const degenerate = [], keep = [];
  for (let f = 0; f < nF; f++) {
    const ia = indices[f * 3], ib = indices[f * 3 + 1], ic = indices[f * 3 + 2];
    if (ia === ib || ib === ic || ia === ic) { degenerate.push(f); continue; }
    const a = ia * 3, b = ib * 3, c = ic * 3;
    const abx = positions[b] - positions[a], aby = positions[b + 1] - positions[a + 1], abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a], acy = positions[c + 1] - positions[a + 1], acz = positions[c + 2] - positions[a + 2];
    const cx = aby * acz - abz * acy, cy = abz * acx - abx * acz, cz = abx * acy - aby * acx;
    if ((cx * cx + cy * cy + cz * cz) / 4 < areaTol * areaTol) degenerate.push(f); else keep.push(f);
  }
  if (keep.length === 0) { add(errors, 'no_triangles', 'Every triangle in the file has zero area.'); return result(); }

  // ── Topology: reuse topology.js unchanged, on the non-degenerate triangles ──
  const vertices = new Array(nV);
  for (let i = 0; i < nV; i++) vertices[i] = { x: positions[i * 3], y: positions[i * 3 + 1], z: positions[i * 3 + 2] };
  const faces = new Array(keep.length);
  for (let k = 0; k < keep.length; k++) {
    const f = keep[k];
    faces[k] = [indices[f * 3], indices[f * 3 + 1], indices[f * 3 + 2]];
  }
  const topo = analyzeMeshTopology({ vertices, faces }, { areaTolerance: areaTol });

  // Edges shared by more than two faces: split into odd and even counts.
  const nmKeys = new Set(topo.nonManifoldEdges);
  const oddKeys = [], evenKeys = [];
  if (nmKeys.size > 0) {
    const counts = new Map();
    for (const fc of faces) {
      for (let k = 0; k < 3; k++) {
        const a = fc[k], b = fc[(k + 1) % 3];
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        if (nmKeys.has(key)) counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    counts.forEach((c, key) => (c % 2 === 1 ? oddKeys : evenKeys).push(key));
  }

  // Where the defects are (mesh coordinates), for the report.
  const edgeMid = (key) => {
    const [a, b] = key.split(',').map(Number);
    return { x: (positions[a * 3] + positions[b * 3]) / 2, y: (positions[a * 3 + 1] + positions[b * 3 + 1]) / 2, z: (positions[a * 3 + 2] + positions[b * 3 + 2]) / 2 };
  };
  const vertexAt = (i) => ({ x: positions[i * 3], y: positions[i * 3 + 1], z: positions[i * 3 + 2] });
  const centroidOf = (f) => {
    const a = indices[f * 3] * 3, b = indices[f * 3 + 1] * 3, c = indices[f * 3 + 2] * 3;
    return { x: (positions[a] + positions[b] + positions[c]) / 3, y: (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3, z: (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3 };
  };
  if (degenerate.length) defects.degenerateFaces = { count: degenerate.length, samples: degenerate.slice(0, 5).map(centroidOf) };
  if (evenKeys.length) defects.nonManifoldEdgesEven = { count: evenKeys.length, samples: evenKeys.slice(0, 5).map(edgeMid) };
  if (oddKeys.length) defects.nonManifoldEdgesOdd = { count: oddKeys.length, samples: oddKeys.slice(0, 5).map(edgeMid) };
  if (topo.nonManifoldVertexCount) defects.nonManifoldVertices = { count: topo.nonManifoldVertexCount, samples: topo.nonManifoldVertices.slice(0, 5).map(vertexAt) };

  stats.edges = topo.edgeCount;
  stats.degenerateTriangles = degenerate.length;
  stats.topology = {
    manifold: topo.manifold, watertight: topo.watertight,
    orientationConsistent: topo.orientationConsistent,
    boundaryEdges: topo.boundaryEdgeCount, nonManifoldEdges: topo.nonManifoldEdgeCount,
    nonManifoldEdgesOdd: oddKeys.length, nonManifoldEdgesEven: evenKeys.length,
    nonManifoldVertices: topo.nonManifoldVertexCount, degenerateFaces: degenerate.length,
  };

  // ── Classify: always blocking, strict-only blocking, advisory ──
  if (topo.boundaryEdgeCount > 0) {
    add(errors, 'open_edges',
      `The mesh has ${topo.boundaryEdgeCount} open edge(s), so it is not a closed solid (holes or missing faces). ` +
      `Select the non-manifold/open geometry in your 3D app, close the holes, and re-export.`, topo.boundaryEdgeCount);
  }
  if (!topo.orientationConsistent) {
    add(errors, 'inconsistent_orientation',
      `Some faces are wound opposite to their neighbours (flipped normals). ` +
      `Recalculate normals to face outside in your 3D app and re-export.`, topo.orientationInconsistentEdges.length);
  }
  if (!tolerant) {
    if (topo.nonManifoldEdgeCount > 0) {
      add(errors, 'non_manifold_edges',
        `${topo.nonManifoldEdgeCount} edge(s) are shared by more than two faces (internal or doubled faces). ` +
        `Remove internal faces and merge duplicate geometry, then re-export.`, topo.nonManifoldEdgeCount);
    }
    if (topo.nonManifoldVertexCount > 0) {
      add(errors, 'non_manifold_vertices',
        `${topo.nonManifoldVertexCount} vertex/vertices join otherwise separate surface parts at a single point. ` +
        `Separate the parts slightly or merge them properly, then re-export.`, topo.nonManifoldVertexCount);
    }
    if (degenerate.length > 0) {
      add(errors, 'degenerate_faces',
        `${degenerate.length} triangle(s) have zero area. Delete degenerate faces (merge by distance) and re-export.`, degenerate.length);
    }
  } else {
    if (oddKeys.length > 0) {
      add(errors, 'odd_incidence_edges',
        `${oddKeys.length} edge(s) are shared by an odd number of faces (3, 5, ...). Inside/outside would flip across the extra ` +
        `sheet, so this cannot be imported. Remove the stray or doubled faces in your 3D app and re-export.`, oddKeys.length);
    }
    if (evenKeys.length > 0) {
      add(warnings, 'nonmanifold_edges_even',
        `${evenKeys.length} edge(s) are shared by 4 or more faces (an even number: internal or doubled surfaces). Inside/outside is still ` +
        `well defined, but those surfaces may appear as thin internal sheets. The mesh was not modified.`, evenKeys.length);
    }
    if (topo.nonManifoldVertexCount > 0) {
      add(warnings, 'non_manifold_vertices',
        `${topo.nonManifoldVertexCount} vertex/vertices join otherwise separate surface parts at one point. This does not affect ` +
        `distance or inside/outside. The mesh was not modified.`, topo.nonManifoldVertexCount);
    }
    if (degenerate.length > 0) {
      add(warnings, 'degenerate_faces',
         `${degenerate.length} zero-area triangle(s) were found. A ray can never cross one, so they cannot change inside/outside, and the surface is ` +
        `closed without them (checked). They were kept as they are and are skipped by the self-intersection check.`, degenerate.length);
    }
  }
  if (errors.length > 0) {
    const hardBlock = topo.boundaryEdgeCount > 0 || oddKeys.length > 0 || !topo.orientationConsistent;
    return result({ tolerantRetryPossible: !tolerant && !hardBlock });
  }

  // ── Shells: volume sign, nesting depth, expected orientation ──
  const components = findConnectedComponents({ vertices, faces });
  components.forEach(c => { c.faceIndices = c.faceIndices.map(fi => keep[fi]); });   // back to original triangle numbers
  if (components.length > maxComponents) {
    add(errors, 'too_many_components',
      `The file has ${components.length} separate parts (limit ${maxComponents}). Scans with many fragments should be cleaned up first.`,
      components.length);
    return result();
  }

  const origin = [bounds.min[0] + bounds.size[0] / 2, bounds.min[1] + bounds.size[1] / 2, bounds.min[2] + bounds.size[2] / 2];
  const volumes = components.map(c => _shellVolume(positions, indices, c.faceIndices, origin));
  const minVolume = 1e-9 * diag * diag * diag;
  if (volumes.some(v => Math.abs(v) < minVolume)) {
    add(errors, 'zero_volume', 'A part of the mesh encloses (almost) no volume, so it is a flat sheet rather than a solid.');
    return result();
  }

  const boxes = components.map(c =>
    computeBounds(Float64Array.from(c.vertexIndices.flatMap(vi => [positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]]))));
  const boxInside = (a, b) => [0, 1, 2].every(k => boxes[b].min[k] <= boxes[a].min[k] && boxes[a].max[k] <= boxes[b].max[k]);

  // containers[i] = every OTHER shell that surrounds shell i
  const tEps = diag * 1e-9;
  const containers = components.map(() => []);
  for (let i = 0; i < components.length; i++) {
    const vi = components[i].vertexIndices[0];
    const probe = [positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]];
    for (let j = 0; j < components.length; j++) {
      if (i === j || !boxInside(i, j)) continue;
      const where = _classifyPoint(probe, positions, indices, components[j].faceIndices, tEps);
      if (where === 'ambiguous') {
        add(errors, 'containment_ambiguous',
          'Could not tell reliably whether one part lies inside another (the surfaces may touch or intersect). ' +
          'Separate the parts clearly in your 3D app and re-export.');
        return result();
      }
      if (where === 'inside') containers[i].push(j);
    }
  }

  const depth = containers.map(c => c.length);
  const parent = containers.map(list => {
    let best = -1;
    list.forEach(j => { if (best === -1 || depth[j] > depth[best]) best = j; });
    return best;
  });

  // A shell inside another must be wound OPPOSITE to its parent (cavity, or island in a cavity).
  const badNested = [];
  for (let i = 0; i < components.length; i++) {
    if (parent[i] !== -1 && Math.sign(volumes[i]) === Math.sign(volumes[parent[i]])) badNested.push(i);
  }
  if (badNested.length > 0) {
    add(errors, 'nested_solid',
      `${badNested.length} part(s) lie inside another part but are wound the same way as it, so it is unclear whether ` +
      `they are cavities or overlapping solids. Make cavity faces point into the cavity (or remove them) and re-export.`,
      badNested.length);
    return result();
  }

  // Expected orientation by depth: even = outward (+), odd = inward (-). Flip parts that disagree.
  const faceFlipMask = new Uint8Array(nF);
  let flipped = 0;
  components.forEach((c, i) => {
    const desired = depth[i] % 2 === 0 ? 1 : -1;
    if (Math.sign(volumes[i]) !== desired) {
      c.faceIndices.forEach(f => { faceFlipMask[f] = 1; });
      flipped++;
    }
  });
  if (flipped === components.length) {
    add(warnings, 'inside_out', 'All faces pointed inward. The winding was reversed (the shape itself is unchanged).');
  } else if (flipped > 0) {
    add(warnings, 'components_flipped',
      `${flipped} part(s) were wound the wrong way round and had their winding reversed (the shapes themselves are unchanged).`, flipped);
  }

  // Material volume: outward shells add, cavities subtract, islands add again.
  stats.volume = volumes.reduce((s, v, i) => s + (depth[i] % 2 === 0 ? Math.abs(v) : -Math.abs(v)), 0);
  stats.components = components.length;
  stats.cavities = depth.filter(d => d % 2 === 1).length;
  stats.maxNestingDepth = Math.max(...depth);
  stats.componentVolumes = volumes.map(Math.abs);
  stats.componentDepths = depth;
  stats.componentGenus = topo.components.map(c => c.genus);
  stats.genus = topo.genus; // null for multi-part or non-manifold meshes: see componentGenus

  const rootParts = depth.filter(d => d === 0).length;
  if (rootParts > 1) {
    add(warnings, 'multiple_components', `The file contains ${rootParts} separate solid parts.`, rootParts);
  }
  return result({ needsFlip: flipped > 0, faceFlipMask: flipped > 0 ? faceFlipMask : null, flippedComponents: flipped });
}