// src/utils/embedFrameTransform.js
//
// Shared, pure helpers for converting an embed frame (from
// deriveEmbedFramesFromMask — positions/directions in the HOST NODE'S OWN
// LOCAL, pre-transform space) into the host's PARENT space (the space
// hostSDF/p actually operate in).
//
// Extracted from NodeEvaluator.js so that src/hseg/ modules (the mask-
// driven guest-projection equivalence harness and its production
// reconstruction) can call the EXACT SAME function NodeEvaluator.js's
// real embedNode case uses, rather than each maintaining its own copy —
// which would let an equivalence proof silently drift from what
// production code actually does. Also avoids a circular import between
// src/graph/ and src/hseg/ (NodeEvaluator.js calls INTO hseg production
// modules; those modules should never need to import back from
// NodeEvaluator.js for shared math).
//
// Pure extraction, no logic changed.

import { applyForwardTransform3D } from './transform3D.js';

/**
 * Rotate a direction vector (no translation/pivot) FORWARD — host local
 * space -> host parent space.
 */
export function forwardRotateDirection(dir, t) {
  const rx = t.rotateX ?? 0, ry = t.rotateY ?? 0, rz = t.rotateZ ?? 0;
  let x = dir.x, y = dir.y, z = dir.z;
  if (rx !== 0) {
    const c = Math.cos(rx), s = Math.sin(rx);
    const ny = y*c - z*s, nz = y*s + z*c;
    y = ny; z = nz;
  }
  if (ry !== 0) {
    const c = Math.cos(ry), s = Math.sin(ry);
    const nx = x*c + z*s, nz = -x*s + z*c;
    x = nx; z = nz;
  }
  if (rz !== 0) {
    const c = Math.cos(rz), s = Math.sin(rz);
    const nx = x*c - y*s, ny = x*s + y*c;
    x = nx; y = ny;
  }
  return { x, y, z };
}

/**
 * Convert one embed frame into the host's PARENT space.
 */
export function transformFrameToHostParentSpace(frame, hostTransform) {
  const scale = hostTransform.scale ?? 1;
  const safeScale = Math.abs(scale) > 1e-6 ? scale : 1e-6;
  const c0 = applyForwardTransform3D(frame.c0, hostTransform);
  const N  = forwardRotateDirection(frame.N, hostTransform);
  const T  = forwardRotateDirection(frame.T, hostTransform);
  const B = {
    x: N.y*T.z - N.z*T.y,
    y: N.z*T.x - N.x*T.z,
    z: N.x*T.y - N.y*T.x,
  };
  return {
    c0, N, T, B,
    Sxx: frame.Sxx / safeScale,
    Sxy: frame.Sxy / safeScale,
    Syy: frame.Syy / safeScale,
  };
}