// src/import/ImportGeometry.js
//
// Orchestrator: decode -> (axis/scale options) -> weld -> validate -> identities.
// Stops at a validated canonical mesh. The distance evaluator is in meshDistance.js.
//
// Three identities are kept separate:
//   source.sha256               the file's bytes
//   identity.canonicalMeshHash  the imported mesh content (see canonicalMeshHash below)
//   (HSEG fingerprints and Macro fingerprints describe CONSTRUCTIONS that use the mesh,
//    and are not computed here.)
// A node's own transform never changes the imported asset or its hashes.

import { decodeSTL, weldTriangleSoup } from './stlDecoder.js';
import { validateImportedMesh, flipWinding, computeBounds } from './validateMesh.js';
import { createMeshDistanceEvaluator, startSelfIntersectionCheck, bakeMeshVolume, peekMeshBVH, sampleVolume } from './meshDistance.js';

export const CANONICAL_HASH_VERSION = 1;

/**
 * Identity of the imported MESH CONTENT, independent of how the file was written.
 * Different from the source-file hash (identity of the bytes) and from any HSEG
 * fingerprint (identity of a construction that USES the mesh).
 *
 * Canonical form:
 *   1. coordinates are rounded to a grid of size `quantum` (a power of two near
 *      diagonal x 1e-6), so float32 noise below that size doesn't change the hash;
 *   2. vertices that land on the same grid point are merged, then sorted;
 *   3. each triangle is rotated so its smallest vertex comes first (this keeps its
 *      winding direction), and the triangles are sorted;
 *   4. version, quantum, counts and the sorted data are hashed with SHA-256.
 *
 * Equal hashes mean the same canonical content. Different hashes do NOT prove the
 * geometry differs: two files that differ by noise right at a rounding boundary can
 * hash differently. For Macro that errs on the safe side (extra staleness, never missed
 * staleness). Position, scale and axis conversion ARE part of the content.
 * Bytes are hashed in the platform's native byte order (little-endian in all current browsers).
 */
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

async function _sha256Hex(buf) {
  try {
    if (!globalThis.crypto || !globalThis.crypto.subtle) return null;
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return null; }
}

/**
 * @param {ArrayBuffer} arrayBuffer  the STL file's bytes
 * @param {object} [options]
 * @param {string} [options.name]      file name, kept as provenance
 * @param {'Y'|'Z'} [options.upAxis]   'Z' rotates Z-up files (Blender, CAD) to Isoline's Y-up. Default 'Y' = unchanged.
 * @param {number} [options.scale]     explicit uniform scale (e.g. 0.001 for mm to m). Default 1 = unchanged.
 * @param {number} [options.weldRelTol] corner-merge distance as a fraction of the model diagonal
 * @param {number} [options.weldTolerance] absolute corner-merge distance; overrides the computed one. 0 = merge only identical corners.
 * @param {'strict'|'tolerant'} [options.topologyPolicy='strict'] see validateMesh.js
 * @returns {Promise<{ok:boolean, geometry:object|null, report:object}>}
 */
export async function importSTL(arrayBuffer, options = {}) {
  const { name = 'untitled.stl', upAxis = 'Y', scale = 1, weldRelTol = 1e-6, maxTriangles, topologyPolicy = 'strict' } = options;
  const fail = (code, message) => ({
    ok: false, geometry: null,
    report: { ok: false, needsFlip: false, errors: [{ code, message }], warnings: [], stats: null, checks: null },
  });

  if (upAxis !== 'Y' && upAxis !== 'Z') return fail('bad_option', `upAxis must be 'Y' or 'Z' (got ${upAxis}).`);
  if (!(scale > 0) || !Number.isFinite(scale)) return fail('bad_option', `scale must be a positive number (got ${scale}).`);
  if (topologyPolicy !== 'strict' && topologyPolicy !== 'tolerant') return fail('bad_option', `topologyPolicy must be 'strict' or 'tolerant' (got ${topologyPolicy}).`);
  if (options.weldTolerance !== undefined && !(Number.isFinite(options.weldTolerance) && options.weldTolerance >= 0)) {
    return fail('bad_option', `weldTolerance must be a number >= 0 (got ${options.weldTolerance}).`);
  }

  let decoded;
  try { decoded = decodeSTL(arrayBuffer); }
  catch (e) { return fail('decode_failed', e.message); }
  const soup = decoded.soup; // our own copy; the input buffer is never modified

  // Explicit, recorded transforms only. Z-up -> Y-up is a proper rotation, so winding is preserved.
  if (upAxis === 'Z' || scale !== 1) {
    for (let i = 0; i < soup.length; i += 3) {
      let x = soup[i], y = soup[i + 1], z = soup[i + 2];
      if (upAxis === 'Z') { const ny = z, nz = -y; y = ny; z = nz; }
      soup[i] = x * scale; soup[i + 1] = y * scale; soup[i + 2] = z * scale;
    }
  }

  const rawBounds = computeBounds(soup);
  if (!(rawBounds.diagonal > 0)) return fail('empty_extent', 'The model has no extent (all points are identical).');

  // Corners that should coincide can differ by float32 rounding, which scales with how far
  // the model is from the origin (not with its size). 4 x float32 epsilon x the largest
  // coordinate covers that.
  const maxAbsCoord = Math.max(...rawBounds.min.map(Math.abs), ...rawBounds.max.map(Math.abs));
  const weldTolerance = options.weldTolerance !== undefined
    ? options.weldTolerance
    : Math.max(rawBounds.diagonal * weldRelTol, maxAbsCoord * 1.1920929e-7 * 4);
  const welded = weldTriangleSoup(soup, weldTolerance);

  const report = validateImportedMesh(welded, { maxTriangles, topologyPolicy });
  report.sourceFormat = decoded.format;

  // Defect locations are reported in the FILE's own coordinates (what you would see in Blender):
  // undo the scale and the axis conversion applied above.
  const toFile = (p) => {
    let x = p.x / scale, y = p.y / scale, z = p.z / scale;
    if (upAxis === 'Z') { const fy = -z, fz = y; y = fy; z = fz; }
    return { x, y, z };
  };
  Object.values(report.defects || {}).forEach(d => { d.samplesFile = d.samples.map(toFile); });

  if (!report.ok) {
    if (report.tolerantRetryPossible) {
      report.hint = 'This file is rejected only for defects that do not affect distance or inside/outside evaluation ' +
        '(the mesh is never modified). It can be imported with topologyPolicy: "tolerant"; the defects are then listed as warnings.';
    }
    return { ok: false, geometry: null, report };
  }

  const indices = report.needsFlip ? flipWinding(welded.indices, report.faceFlipMask) : welded.indices;
  const mesh = { positions: welded.positions, indices };
  const sha256 = await _sha256Hex(arrayBuffer);
  const canonical = await canonicalMeshHash(mesh);

  const geometry = {
    type: 'importedMesh',
    version: 1,
    source: {
      format: decoded.format, name, byteLength: arrayBuffer.byteLength, sha256,
      transformApplied: { upAxis, scale }, weldTolerance, orientationNormalized: report.needsFlip,
      topologyPolicy,
    },
    identity: {
      canonicalMeshHash: canonical.sha256,
      canonicalQuantum: canonical.quantum,
      hashVersion: canonical.version,
    },
    mesh,
    bounds: report.stats.bounds,
    stats: report.stats,
    // Expensive checks run after the quick preview. See meshDistance.js startSelfIntersectionCheck.
    validation: {
      topology: { policy: topologyPolicy, defects: report.defects },
      selfIntersection: {
        status: 'not_run', checked: false, completed: false, detected: null,
        intersectionCount: 0, progress: 0, reason: 'not run yet',
      },
    },
  };
  return { ok: true, geometry, report };
}

/** Plain-text summary for a UI panel or the console. */
export function formatImportReport(result) {
  const r = result.report;
  const lines = [result.ok ? 'Import passed the V1 checks' : 'Import rejected'];
  r.errors.forEach(e => lines.push('✗ ' + e.message));
  r.warnings.forEach(w => lines.push('! ' + w.message));
  if (r.defects) {
    const names = {
      degenerateFaces: 'zero-area triangles', nonManifoldEdgesEven: 'edges shared by 4 or more faces',
      nonManifoldEdgesOdd: 'edges shared by an odd number of faces', nonManifoldVertices: 'pinch vertices',
    };
    Object.entries(r.defects).forEach(([k, d]) => {
      if (d.samplesFile && d.samplesFile.length) {
        const where = d.samplesFile.slice(0, 3).map(p => `(${p.x.toFixed(3)}, ${p.y.toFixed(3)}, ${p.z.toFixed(3)})`).join(', ');
        lines.push(`  ${names[k] || k}: e.g. near file coordinates ${where}`);
      }
    });
  }
  if (r.hint) lines.push('→ ' + r.hint);
  if (r.stats && r.stats.bounds) {
    const s = r.stats.bounds.size.map(v => +v.toPrecision(4));
    lines.push(`Size: ${s[0]} x ${s[1]} x ${s[2]} (file units; no unit conversion applied)`);
    lines.push(`${r.stats.triangles} triangles, ${r.stats.vertices} vertices`);
  }
  if (r.policy) lines.push(`Topology policy: ${r.policy}${r.policy === 'tolerant' ? ' (advisory defects are listed above as warnings; the mesh was not modified)' : ''}`);
  if (result.ok && r.checks) {
    lines.push(`Checked: ${r.checks.performed.join(', ')}.`);
    // Other unchecked items stay listed. Self-intersection has its own live status line below.
    const others = r.checks.notPerformed.filter(c => c !== 'self-intersection');
    if (others.length) lines.push(`Not checked: ${others.join(', ')} (so acceptance does not prove the mesh is a valid solid).`);
    const si = result.geometry && result.geometry.validation && result.geometry.validation.selfIntersection;
    lines.push(describeSelfIntersection(si).text);
  }
  return lines.join('\n');
}

/**
 * What the UI should say about the self-intersection stage. An unchecked mesh is never shown as clean.
 * Definition used: triangles that share no vertex count as intersecting if they touch at all.
 * @returns {{level: 'ok'|'info'|'warning'|'error', text: string}}
 */
export function describeSelfIntersection(si) {
  if (!si || si.status === 'not_run') {
    return { level: 'warning', text: 'Not checked: self-intersection (so acceptance does not prove the mesh is a valid solid).' };
  }
  const pct = Math.round((si.progress || 0) * 100);
  const n = si.intersectionCount || 0;
  const skipped = si.degenerateSkipped ? ` ${si.degenerateSkipped} zero-area triangle(s) were skipped.` : '';
  if (si.status === 'running') {
    if (si.detected === true) {
      return { level: 'error', text: `Self-intersection check running (${pct}%): ${n} intersecting triangle pair(s) found so far.` };
    }
    return { level: 'info', text: `Self-intersection check running: ${pct}% done, none found so far.` };
  }
  if (si.status === 'completed') {
    if (si.detected === true) {
      return { level: 'error', text: `Self-intersection check completed: FOUND ${n} intersecting triangle pair(s). Inside/outside results near them may be unreliable.${skipped}` };
    }
    return { level: 'ok', text: 'Self-intersection check completed: none found (surfaces that merely touch count as intersecting).' + skipped };
  }
  if (si.status === 'cancelled') {
    if (si.detected === true) {
      return { level: 'error', text: `Self-intersection FOUND (${n} pair(s)) before the check was cancelled at ${pct}%; there may be more.` };
    }
    return { level: 'warning', text: `Self-intersection check was CANCELLED at ${pct}%: result unknown, not confirmed clean.` };
  }
  // 'incomplete'
  if (si.detected === true) {
    return { level: 'error', text: `Self-intersection FOUND (${n} pair(s)); the check stopped early (${si.reason}), so there may be more.` };
  }
  return { level: 'warning', text: `Self-intersection check INCOMPLETE (${si.reason}): result unknown, not confirmed clean. Run the thorough check for a definite answer.` };
}

/**
 * True only when the self-intersection stage ran to completion and found nothing. This says nothing
 * about the other import checks (those are in the import report).
 */
export function hasCleanSelfIntersectionResult(geometry) {
  const si = geometry && geometry.validation && geometry.validation.selfIntersection;
  return !!si && si.status === 'completed' && si.detected === false;
}

// ═══════════════════════════════════════════════════════════════════════════
// Asset registry and graph integration
// ═══════════════════════════════════════════════════════════════════════════
//
// An imported mesh is large, so graph nodes never contain it. A node stores only the canonical content hash
// (identity.canonicalMeshHash) as params.assetId; the mesh lives here. The file NAME lives here too, not in the
// node, so renaming a file can never make a frozen Macro stale.
// NOT persisted yet: after a page reload the registry is empty and imported nodes evaluate as empty space
// (flagged on the node as _assetMissing) until persistence is built.

const _assets = new Map();   // canonical hash -> { id, geometry, evaluator }

export function registerImportedAsset(geometry) {
  const id = geometry && geometry.identity && geometry.identity.canonicalMeshHash;
  if (!id) {
    throw new Error('registerImportedAsset: the geometry has no canonical hash (crypto.subtle needs https or localhost).');
  }
  if (!_assets.has(id)) _assets.set(id, { id, geometry, evaluator: null });   // same content = same asset: keep the first
  return id;
}

export function getImportedAsset(id) { return _assets.get(id) || null; }

/** The distance evaluator for an asset (built on first use and shared by every node using the asset). */
export function getImportedAssetEvaluator(id) {
  const a = _assets.get(id);
  if (!a) return null;
  if (!a.evaluator) {
    // 'nan' for invalid query points so a render loop never throws (counted in evaluator.stats.invalid);
    // ambiguous signs follow the evaluator's default policy and are counted in evaluator.stats.ambiguous.
    a.evaluator = createMeshDistanceEvaluator(a.geometry, { onInvalidQuery: 'nan' });
  }
  return a.evaluator;
}

export function listImportedAssets() {
  return [..._assets.values()].map(a => ({
    id: a.id, name: a.geometry.source.name, triangles: a.geometry.stats.triangles, bounds: a.geometry.bounds,
    topologyPolicy: a.geometry.source.topologyPolicy,
    selfIntersection: a.geometry.validation.selfIntersection.status,
    evaluatorStats: a.evaluator ? { ...a.evaluator.stats } : null,
    volume: a.volume ? { nx: a.volume.nx, ny: a.volume.ny, nz: a.volume.nz, cell: a.volume.cell, range: a.volume.range,
                         width: a.volume.width, height: a.volume.height, resolutionUsed: a.volume.params.resolutionUsed, megabytes: +(a.volume.data.byteLength / 1048576).toFixed(2) } : null,
    bake: a.bake ? a.bake.state.status : 'none',
  }));
}

export function removeImportedAsset(id) {
  const a = _assets.get(id);
  if (a && a.bake && a.bake.handle && a.bake.state.status === 'running') a.bake.handle.cancel();
  return _assets.delete(id);
}

/** Starts the self-intersection stage on a registered asset (see meshDistance.js startSelfIntersectionCheck). */
export function runSelfIntersectionCheck(id, options = {}) {
  const a = _assets.get(id);
  if (!a) throw new Error(`runSelfIntersectionCheck: no imported asset ${String(id).slice(0, 12)}...`);
  return startSelfIntersectionCheck(a.geometry, options);
}

/**
 * Import an STL and add it to the graph as an importedGeometry node.
 * Defaults (this is the user-facing entry point): topologyPolicy 'tolerant', fit-to-view on.
 *
 * @param {NodeGraph} graph
 * @param {ArrayBuffer} arrayBuffer
 * @param {object} [options]  everything importSTL accepts (name, upAxis, scale, weldTolerance, topologyPolicy), plus:
 * @param {boolean} [options.fit=true]       set the NODE's transform so the largest side is fitSize and the centre is at the origin
 * @param {number}  [options.fitSize=4]
 * @param {{x,y}}   [options.uiPos]          where the node card goes on the canvas
 * @param {boolean} [options.connectToOutput=true]  wire it to the graph's output node, if there is one
 * @returns {Promise<{ok:boolean, node:object|null, result:object, transform:object|null}>}
 */
export async function importSTLAsNode(graph, arrayBuffer, options = {}) {
  const { fit = true, fitSize = 4, uiPos = { x: 0, y: 0 }, connectToOutput = true, ...rest } = options;
  const result = await importSTL(arrayBuffer, { topologyPolicy: 'tolerant', ...rest });
  if (!result.ok) return { ok: false, node: null, result, transform: null };

  let id;
  try { id = registerImportedAsset(result.geometry); }
  catch (e) {
    result.ok = false;
    result.report.errors.push({ code: 'no_hash', message: e.message });
    return { ok: false, node: null, result, transform: null };
  }

  // Fit-to-view is a visible, reversible change to the NODE's transform fields. The mesh itself is untouched.
  let transform = null;
  if (fit) {
    const b = result.geometry.bounds;
    const s = fitSize / Math.max(b.size[0], b.size[1], b.size[2]);
    const c = [0, 1, 2].map(k => (b.min[k] + b.max[k]) / 2);
    transform = { scale: s, posX: -s * c[0], posY: -s * c[1], posZ: -s * c[2] };   // world = pos + s * local
  }
  // The asset is registered BEFORE the node exists, because adding a node may trigger an immediate re-render.
  const node = graph.addNode('importedGeometry', { assetId: id }, uiPos, null, transform);

  if (connectToOutput) {
    let out = null;
    graph.nodes.forEach(n => { if (n.type === 'outputNode') out = n; });
    if (out) { try { graph.addEdge(node.id, 'sdf', out.id, 'sdf'); } catch (e) { /* leave it unconnected */ } }
  }
  return { ok: true, node, result, transform };
}

// ── Baked distance volumes (the GPU path) ───────────────────────────────────
// A mesh is baked once into a distance volume (meshDistance.js, section 4) which the ray marcher samples as a texture.
// Bakes are background jobs. Until one finishes, the shader draws the mesh's bounding box. Listeners are told when a bake
// ends (completed / cancelled / failed) so the scene can regenerate its shader.

const _volumeListeners = new Set();
let _limitsProvider = null;
// previewResolution: when the full resolution is much larger, a coarse volume is baked FIRST (in a second or two) so the
// mesh appears almost immediately; the full-resolution volume then replaces it automatically. 0 turns the preview off.
const _volumeDefaults = { resolution: 160, rangeCells: 4, auto: true, previewResolution: 48 };

/** fn() -> { maxTextureSize, maxUnits } | null. Read when a bake STARTS (the renderer does not exist at import time). */
export function setVolumeLimitsProvider(fn) { _limitsProvider = fn; }
export function setVolumeDefaults(o) { Object.assign(_volumeDefaults, o); return { ..._volumeDefaults }; }
export function onAssetVolumeEvent(cb) { _volumeListeners.add(cb); return () => _volumeListeners.delete(cb); }
function _emitVolumeEvent(evt) { _volumeListeners.forEach(cb => { try { cb(evt); } catch (e) { console.error(e); } }); }

export function getImportedAssetVolume(id) { const a = _assets.get(id); return a && a.volume ? a.volume : null; }

/**
 * Bakes (or re-uses) the distance volume of an asset. Same settings and already baked/running: returns that job.
 * @param {object} [options] { resolution, rangeCells, maxTextureSize, force, ...anything bakeMeshVolume accepts }
 * @returns {{promise, cancel, state}}
 */
export function bakeAssetVolume(id, options = {}) {
  const a = _assets.get(id);
  if (!a) throw new Error(`bakeAssetVolume: no imported asset ${String(id).slice(0, 12)}...`);
  const limits = (_limitsProvider && _limitsProvider()) || {};
  const opts = {
    resolution: _volumeDefaults.resolution, rangeCells: _volumeDefaults.rangeCells,
    maxTextureSize: limits.maxTextureSize || 4096, ...options,
  };
  delete opts.force;
  const key = JSON.stringify([opts.resolution, opts.rangeCells, opts.maxTextureSize]);
  if (!options.force) {
    if (a.bake && a.bake.key === key && a.bake.handle && a.bake.state.status === 'running') return a.bake.handle;
    if (a.volume && a.volumeKey === key) return { promise: Promise.resolve(a.volume), cancel() {}, state: { status: 'completed', progress: 1 } };
  }
  if (a.bake && a.bake.handle && a.bake.state.status === 'running') a.bake.handle.cancel();

  const handle = bakeMeshVolume(a.geometry, opts);          // may throw (for example: cannot fit into the texture limit)
  a.bake = { key, handle, state: handle.state };
  const L = handle.state.layout, t0 = performance.now();
  console.info(`Baking a distance volume for "${a.geometry.source.name}": ${L.nx} x ${L.ny} x ${L.nz} points, ` +
    `${L.width} x ${L.height} texture${L.resolutionUsed < L.resolutionRequested ? ` (resolution reduced from ${L.resolutionRequested} to ${L.resolutionUsed} to fit the GPU)` : ''}. The page stays usable.`);
  handle.promise.then((vol) => {
    if (vol && a.bake && a.bake.handle === handle) {
      a.volume = vol; a.volumeKey = key;
      vol.quality = _volumeCapture(a.geometry.mesh, vol);
      // The preview is coarse on purpose; only judge the full-resolution result (or a forced/explicit rebake).
      if (vol.quality.captured < 0.9 && (vol.params.resolutionUsed >= _volumeDefaults.resolution || !_volumeDefaults.previewResolution)) {
        console.warn(`Distance volume for "${a.geometry.source.name}": only ${Math.round(vol.quality.captured * 100)}% of the surface is resolved ` +
          `at ${vol.params.resolutionUsed} cells, so features thinner than about one cell are eroded or missing in the Ray March view. ` +
          `For more detail: window._isolineImport.bakeVolume("${id}", { resolution: ${Math.round(vol.params.resolutionUsed * 2)}, force: true })`);
      }
      console.info(`Distance volume ready for "${a.geometry.source.name}" in ${((performance.now() - t0) / 1000).toFixed(1)} s ` +
        `(${(vol.data.byteLength / 1048576).toFixed(1)} MB, ${vol.stats.bandPoints.toLocaleString()} band points).`);
    }
    _emitVolumeEvent({ id, status: handle.state.status });
  }).catch((err) => {
    console.error(`Distance volume bake failed for "${a.geometry.source.name}": ${err.message}`);
    _emitVolumeEvent({ id, status: 'failed', error: err.message });
  });
  return handle;
}

/**
 * What the shader generator calls: start a background bake if the asset has none (once; a failed or cancelled bake is
 * NOT retried automatically; call bakeAssetVolume with { force: true } for that).
 */
export function requestAssetVolume(id) {
  const a = _assets.get(id);
  if (!a || !_volumeDefaults.auto || a.volume) return null;
  if (a.bake) return a.bake.handle || null;
  try {
    const { resolution, previewResolution } = _volumeDefaults;
    if (previewResolution && resolution > previewResolution * 1.5) {
      // Coarse first, then the full-resolution volume (the same job, requested again once the preview is done).
      const preview = bakeAssetVolume(id, { resolution: previewResolution });
      preview.promise.then((vol) => { if (vol && _assets.get(id) === a) bakeAssetVolume(id); }).catch(() => {});
      return preview;
    }
    return bakeAssetVolume(id);
  } catch (e) {
    console.error(`Cannot bake a distance volume for "${a.geometry.source.name}": ${e.message}`);
    a.bake = { key: null, handle: null, state: { status: 'failed', reason: e.message } };
    return null;
  }
}

// ── Memory management ──────────────────────────────────────────────────────

/**
 * Removes every asset that no node of `graph` references (except ids in options.keep). EXPLICIT ONLY: undo history or
 * saved scenes may still need an asset, so nothing calls this automatically.
 * @returns {string[]} the removed asset ids
 */
export function collectUnusedAssets(graph, options = {}) {
  const used = new Set();
  graph.nodes.forEach(n => { if (n.type === 'importedGeometry' && n.params.assetId) used.add(n.params.assetId); });
  const keep = new Set(options.keep || []);
  const removed = [];
  [..._assets.keys()].forEach((id) => {
    if (!used.has(id) && !keep.has(id)) { removeImportedAsset(id); removed.push(id); }
  });
  return removed;
}

/** Bytes held by the registry: meshes, BVHs (only those already built) and baked volumes. */
export function assetMemoryReport() {
  let total = 0;
  const assets = [..._assets.values()].map((a) => {
    const m = a.geometry.mesh, bvh = peekMeshBVH(m);
    const meshBytes = m.positions.byteLength + m.indices.byteLength;
    const bvhBytes = bvh ? bvh.nodeBounds.byteLength + bvh.nodeInfo.byteLength + bvh.triOrder.byteLength : 0;
    const volumeBytes = a.volume ? a.volume.data.byteLength : 0;
    total += meshBytes + bvhBytes + volumeBytes;
    return { id: a.id, name: a.geometry.source.name, meshBytes, bvhBytes, volumeBytes };
  });
  return { totalBytes: total, totalMegabytes: +(total / 1048576).toFixed(2), assets };
}

/**
 * How much of the mesh surface the baked volume actually resolves: samples triangle centroids (true distance 0) and counts
 * those where the volume reads within 0.4 cell of zero. A resolved surface reads within about 0.25 cell; a feature thinner than
 * a cell has no lattice point inside it, so the volume never gets close to zero there.
 */
function _volumeCapture(mesh, vol, n = 2000) {
  const idx = mesh.indices, pos = mesh.positions, nF = idx.length / 3;
  const stride = Math.max(1, Math.floor(nF / n));
  let captured = 0, total = 0;
  for (let f = 0; f < nF && total < n; f += stride) {
    const a = idx[3 * f] * 3, b = idx[3 * f + 1] * 3, c = idx[3 * f + 2] * 3;
    const x = (pos[a] + pos[b] + pos[c]) / 3, y = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3, z = (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3;
    total++;
    if (Math.abs(sampleVolume(vol, x, y, z)) <= 0.4 * vol.cell) captured++;
  }
  return { captured: total ? captured / total : 1, sampled: total, threshold: 0.4 };
}

// ── Persistence support ──────────────────────────────────────────────────────
// The database lives in persistence.js. These functions only turn registry entries into plain, storable
// records and back, so the registry stays the single owner of the in-memory data.

/** A storable copy of a model: its details plus the two big number arrays. */
export function exportAssetRecord(id) {
  const a = _assets.get(id);
  if (!a) return null;
  const { mesh, ...rest } = a.geometry;
  const validation = { ...rest.validation };
  const si = validation.selfIntersection;
  // A check that is still running has no result yet, so it is stored as "not run".
  if (si && si.status === 'running') {
    validation.selfIntersection = { status: 'not_run', checked: false, completed: false, detected: null, intersectionCount: 0, progress: 0, reason: 'a check was running when the scene was saved' };
  }
  return { id, kind: 'mesh', schema: 1, geometry: { ...rest, validation }, positions: mesh.positions, indices: mesh.indices };
}

/** Puts a stored model back into the registry. Refuses a record whose fingerprint does not match its id. */
export function importAssetRecord(rec) {
  if (!rec || rec.kind !== 'mesh' || !rec.id || !rec.positions || !rec.indices || !rec.geometry) throw new Error('importAssetRecord: this is not a stored model.');
  if (!rec.geometry.identity || rec.geometry.identity.canonicalMeshHash !== rec.id) throw new Error('importAssetRecord: the stored model does not match its fingerprint.');
  if (_assets.has(rec.id)) return rec.id;      // same content = same model: keep the one already loaded
  const positions = rec.positions instanceof Float64Array ? rec.positions : new Float64Array(rec.positions);
  const indices = rec.indices instanceof Uint32Array ? rec.indices : new Uint32Array(rec.indices);
  _assets.set(rec.id, { id: rec.id, geometry: { ...rec.geometry, mesh: { positions, indices } }, evaluator: null });
  return rec.id;
}

/** A storable copy of the baked 3D data, or null when there is none worth keeping (a coarse preview is not kept). */
export function exportVolumeRecord(id) {
  const a = _assets.get(id);
  if (!a || !a.volume) return null;
  const v = a.volume, d = _volumeDefaults;
  const isPreview = d.previewResolution && v.params.resolutionUsed <= d.previewResolution && d.resolution > d.previewResolution * 1.5;
  if (isPreview) return null;
  return { key: `vol:${id}`, assetId: id, kind: 'volume', schema: 1, volumeKey: a.volumeKey || null, volume: { ...v } };
}

/** Puts stored 3D data back. Returns false (so it is simply baked again) if it is damaged or too big for this graphics card. */
export function importVolumeRecord(rec) {
  const a = rec && _assets.get(rec.assetId);
  const v = rec && rec.volume;
  if (!a || !v || !v.data) return false;
  if (v.data.length !== v.width * v.height * 4) return false;
  const limits = (_limitsProvider && _limitsProvider()) || {};
  if (limits.maxTextureSize && (v.width > limits.maxTextureSize || v.height > limits.maxTextureSize)) return false;
  a.volume = v; a.volumeKey = rec.volumeKey || null;
  _emitVolumeEvent({ id: a.id, status: 'completed' });       // makes the views redraw with the restored data
  return true;
}

/** Recomputes the model's fingerprint from its numbers and compares it with its id (detects damaged data). */
export async function verifyImportedAsset(id) {
  const a = _assets.get(id);
  if (!a) return { ok: false, reason: 'not loaded' };
  const h = await canonicalMeshHash(a.geometry.mesh);
  return { ok: h.sha256 === id, expected: id, actual: h.sha256 };
}