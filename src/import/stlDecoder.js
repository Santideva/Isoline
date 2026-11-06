// src/import/stlDecoder.js
//
// Reads STL (binary or ASCII) into a flat "triangle soup" and welds
// coincident corners into a shared-vertex mesh. Pure functions, no DOM.
//
// STL repeats every corner for every triangle, so a closed cube arrives as
// 36 corners instead of 8 vertices. Welding rebuilds the sharing that the
// topology checks need.

export function decodeSTL(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer)) {
    throw new Error('STL: expected an ArrayBuffer (read the file with file.arrayBuffer()).');
  }
  if (arrayBuffer.byteLength < 15) {
    throw new Error('STL: file is empty or too small to be an STL.');
  }
  const binary = _looksBinary(arrayBuffer);
  const soup = binary ? _decodeBinary(arrayBuffer) : _decodeAscii(arrayBuffer);

  for (let i = 0; i < soup.length; i++) {
    if (!Number.isFinite(soup[i])) {
      throw new Error(`STL: triangle ${Math.floor(i / 9)} contains a non-finite coordinate (NaN or Infinity).`);
    }
  }
  return { format: binary ? 'stl-binary' : 'stl-ascii', soup };
}

// A binary STL's size is exactly 84 + 50 * triangleCount. That is the reliable
// test, because some binary files start with the word "solid" in their header.
function _looksBinary(buf) {
  if (buf.byteLength >= 84) {
    const count = new DataView(buf).getUint32(80, true);
    if (84 + 50 * count === buf.byteLength) return true;
  }
  const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(buf.byteLength, 1024)));
  return !(/^\s*solid/i.test(head) && /facet/i.test(head));
}

function _decodeBinary(buf) {
  const dv = new DataView(buf);
  const count = dv.getUint32(80, true);
  if (count === 0) throw new Error('STL: file contains no triangles.');
  if (84 + 50 * count > buf.byteLength) {
    const fits = Math.max(0, Math.floor((buf.byteLength - 84) / 50));
    throw new Error(`STL: file is truncated (header says ${count} triangles, but only ${fits} fit in the file).`);
  }
  const out = new Float64Array(count * 9);
  let off = 84;
  for (let t = 0; t < count; t++) {
    off += 12; // skip the stored normal; we always use the winding
    for (let k = 0; k < 9; k++) { out[t * 9 + k] = dv.getFloat32(off, true); off += 4; }
    off += 2;  // attribute bytes
  }
  return out;
}

function _decodeAscii(buf) {
  const text = new TextDecoder().decode(buf);
  const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi;
  const nums = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    nums.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
  }
  if (nums.length === 0) throw new Error('STL: no vertices found in the file.');
  if (nums.length % 9 !== 0) throw new Error('STL: ASCII file ends with an incomplete triangle.');
  return Float64Array.from(nums);
}

/**
 * Merge corners that lie within `tolerance` of each other.
 *
 * Guarantees (checked by property tests):
 *   1. every input corner ends up within `tolerance` of the vertex it was assigned to;
 *   2. every pair of output vertices is farther apart than `tolerance`.
 * Greedy and order-dependent: the first corner seen becomes the representative.
 *
 * Spatial hashing: space is cut into cubes of side `tolerance`, so any two points
 * within `tolerance` of each other are in the same or adjacent cubes (27 to scan).
 * The hash is only a bucket ADDRESS. Each candidate's exact integer cube is
 * compared before its distance is tested, so a hash collision can never put a
 * vertex from a different cube into play.
 *
 * @param {Float64Array} soup  9 numbers per triangle
 * @param {number} tolerance   absolute distance
 * @returns {{positions: Float64Array, indices: Uint32Array}}
 */
export function weldTriangleSoup(soup, tolerance) {
  const cornerCount = soup.length / 3;
  const cell = Math.max(tolerance, 1e-12);
  const tol2 = tolerance * tolerance;
  const buckets = new Map();                       // hashed cube -> [vertex index]
  const positions = new Float64Array(cornerCount * 3);
  const cellX = new Float64Array(cornerCount);     // exact integer cube of each vertex
  const cellY = new Float64Array(cornerCount);
  const cellZ = new Float64Array(cornerCount);
  const indices = new Uint32Array(cornerCount);
  let vertexCount = 0;

  const bucketKey = (ix, iy, iz) =>
    (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) | 0;

  for (let i = 0; i < cornerCount; i++) {
    const x = soup[i * 3], y = soup[i * 3 + 1], z = soup[i * 3 + 2];
    const ix = Math.floor(x / cell), iy = Math.floor(y / cell), iz = Math.floor(z / cell);

    let found = -1;
    search:
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const tx = ix + dx, ty = iy + dy, tz = iz + dz;
          const bucket = buckets.get(bucketKey(tx, ty, tz));
          if (!bucket) continue;
          for (const vi of bucket) {
            if (cellX[vi] !== tx || cellY[vi] !== ty || cellZ[vi] !== tz) continue; // exact cube check
            const ex = positions[vi * 3] - x, ey = positions[vi * 3 + 1] - y, ez = positions[vi * 3 + 2] - z;
            if (ex * ex + ey * ey + ez * ez <= tol2) { found = vi; break search; }
          }
        }
      }
    }

    if (found === -1) {
      found = vertexCount++;
      positions[found * 3] = x; positions[found * 3 + 1] = y; positions[found * 3 + 2] = z;
      cellX[found] = ix; cellY[found] = iy; cellZ[found] = iz;
      const key = bucketKey(ix, iy, iz);
      let bucket = buckets.get(key);
      if (!bucket) { bucket = []; buckets.set(key, bucket); }
      bucket.push(found);
    }
    indices[i] = found;
  }

  return { positions: positions.slice(0, vertexCount * 3), indices };
}