// src/import/canonicalMeshHash.js
//
// Identity of the imported MESH CONTENT, independent of how the file was written.
// Different from the source-file hash (identity of the bytes) and from any HSEG
// fingerprint (identity of a construction that USES the mesh).
//
// Canonical form:
//   1. coordinates are rounded to a grid of size `quantum` (a power of two near
//      diagonal x 1e-6), so float32 noise below that size doesn't change the hash;
//   2. vertices that land on the same grid point are merged, then sorted;
//   3. each triangle is rotated so its smallest vertex comes first (this keeps its
//      winding direction), and the triangles are sorted;
//   4. version, quantum, counts and the sorted data are hashed with SHA-256.
//
// Equal hashes mean the same canonical content. Different hashes do NOT prove the
// geometry differs: two files that differ by noise right at a rounding boundary can
// hash differently. For Macro that errs on the safe side (extra staleness, never missed
// staleness). Position, scale and axis conversion ARE part of the content.
// Note: bytes are hashed in the platform's native byte order (little-endian in all
// current browsers).

import { computeBounds } from './validateMesh.js';

export const CANONICAL_HASH_VERSION = 1;

export async function canonicalMeshHash(mesh, options = {}) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return { sha256: null, version: CANONICAL_HASH_VERSION, quantum: null };

  const { positions, indices } = mesh;
  const nV = positions.length / 3, nF = indices.length / 3;
  const diag = computeBounds(positions).diagonal;
  const quantum = options.quantum ?? Math.pow(2, Math.round(Math.log2(diag * 1e-6)));

  // 1-2. quantize, merge identical grid points, sort
  const idOfKey = new Map(), grid = [], remap = new Int32Array(nV);
  for (let i = 0; i < nV; i++) {
    const qx = Math.round(positions[i * 3] / quantum) + 0;       // "+ 0" turns -0 into 0
    const qy = Math.round(positions[i * 3 + 1] / quantum) + 0;
    const qz = Math.round(positions[i * 3 + 2] / quantum) + 0;
    const key = `${qx},${qy},${qz}`;
    let id = idOfKey.get(key);
    if (id === undefined) { id = grid.length; grid.push([qx, qy, qz]); idOfKey.set(key, id); }
    remap[i] = id;
  }
  const order = grid.map((_, i) => i).sort((a, b) =>
    grid[a][0] - grid[b][0] || grid[a][1] - grid[b][1] || grid[a][2] - grid[b][2]);
  const rank = new Int32Array(grid.length);
  order.forEach((g, r) => { rank[g] = r; });

  // 3. canonical triangles
  const tris = new Array(nF);
  for (let f = 0; f < nF; f++) {
    let a = rank[remap[indices[f * 3]]], b = rank[remap[indices[f * 3 + 1]]], c = rank[remap[indices[f * 3 + 2]]];
    if (b < a && b < c) { const t = a; a = b; b = c; c = t; }
    else if (c < a && c < b) { const t = c; c = b; b = a; a = t; }
    tris[f] = [a, b, c];
  }
  tris.sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2]);

  // 4. serialize and hash
  const header = new Float64Array([CANONICAL_HASH_VERSION, quantum, grid.length, tris.length]);
  const vbuf = new Float64Array(grid.length * 3);
  order.forEach((g, r) => { vbuf[r * 3] = grid[g][0]; vbuf[r * 3 + 1] = grid[g][1]; vbuf[r * 3 + 2] = grid[g][2]; });
  const tbuf = new Uint32Array(tris.length * 3);
  tris.forEach((t, i) => { tbuf[i * 3] = t[0]; tbuf[i * 3 + 1] = t[1]; tbuf[i * 3 + 2] = t[2]; });

  const bytes = new Uint8Array(header.byteLength + vbuf.byteLength + tbuf.byteLength);
  bytes.set(new Uint8Array(header.buffer), 0);
  bytes.set(new Uint8Array(vbuf.buffer), header.byteLength);
  bytes.set(new Uint8Array(tbuf.buffer), header.byteLength + vbuf.byteLength);
  const digest = await subtle.digest('SHA-256', bytes);
  const sha256 = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  return { sha256, version: CANONICAL_HASH_VERSION, quantum };
}