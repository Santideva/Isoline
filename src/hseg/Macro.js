// src/hseg/Macro.js
//
// Materialization boundary over HSEG. Knows nothing about geometry: identity
// comes from HSEG IR fingerprints plus a context-supplied dependency resolver.
//
//   LIVE --freeze--> VALID --(dependency/construction change)--> STALE --rebake--> VALID

import { computeDependencyFingerprint } from './fingerprint.js';
import { canonicalStringify, fingerprint as hashValue } from '../utils/fingerprint.js';

export class StaleMacroError extends Error {
  constructor(report) {
    super(`Macro is stale (${report.reasons.join('; ')})`);
    this.name = 'StaleMacroError';
    this.report = report;
  }
}

const _detach = (v) => {
  if (typeof v === 'function') return null;          // no closures in a frozen IR
  if (Array.isArray(v)) return v.map(_detach);
  if (v && typeof v === 'object') {
    const o = {};
    Object.keys(v).forEach(k => { o[k] = _detach(v[k]); });
    return o;
  }
  return v;
};
const _deepFreeze = (v) => {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); Object.values(v).forEach(_deepFreeze); }
  return v;
};

function identify(nodeId, context) {
  const { ir, sdf } = context.buildIR(nodeId);
  const shell = context.shellState(nodeId);
  // The construction written out as plain data (no node numbers), so it can be stored and compared. Optional for custom contexts.
  const definition = context.canonicalDefinition ? context.canonicalDefinition(nodeId) : null;
  // Shell = conservative superset of the node's own inputs; passed through the
  // documented capturedRuntimeParameters slot of computeDependencyFingerprint.
  const r = computeDependencyFingerprint(ir, context.resolveExternalState, { shell });
  const dependencyState = hashValue(canonicalStringify({
    deps: r.resolvedDependencies.map(d => ({ path: d.path, kind: d.kind, state: d.state.text })),
    shell,
  }));
  return {
    ir, sdf, shell, dependencyState, definition,
    compilationFingerprint: r.compilationFingerprint,
    dependencyFingerprint: r.dependencyFingerprint,
    sessionOnly: r.sessionOnly,
  };
}

export class Macro {
  /**
   * @param {number} nodeId
   * @param {object} context  from createMacroContext
   * @param {object} options
   * @param {(sdf, info) => Function} options.materializer  REQUIRED. Returns the
   *   frozen evaluator: (point) => number. Called once per bake.
   * @param {boolean} [options.allowAnimated=false]
   * @param {boolean} [options.allowSessionOnly=false]
   */
  static freeze(nodeId, context, options = {}) {
    if (typeof options.materializer !== 'function') {
      throw new Error('Macro.freeze: options.materializer is required (sdf, info) => (point) => number.');
    }
    const m = new Macro(nodeId, options);
    m._bake(context);
    return m;
  }

  constructor(nodeId, options) {
    this.type = 'macro';
    this.version = 1;
    this.nodeId = nodeId;
    this.generation = 0;
    this._options = options;
    this._opened = false;
  }

  get materialization() { return this._materialization; }

  _bake(context) {
    const o = this._options;
    if (!o.allowAnimated) {
      const animated = context.animatedNodes(this.nodeId);
      if (animated.length) {
        throw new Error(`Macro.freeze: node ${this.nodeId} depends on animated/time-varying node(s) [${animated.join(', ')}]; a frozen result would silently depend on the freeze instant. Freeze those nodes first, or pass allowAnimated.`);
      }
    }
    const id = identify(this.nodeId, context);
    if (id.sessionOnly && !o.allowSessionOnly) {
      throw new Error('Macro.freeze: construction contains opaque (session-only) parts, so its identity is not reproducible across rebuilds. Tag it with semantic info, or pass allowSessionOnly.');
    }
    const materialization = o.materializer(id.sdf, { nodeId: this.nodeId, ir: id.ir });
    if (typeof materialization !== 'function') throw new Error('Macro materializer must return a function (point) => number.');

    // Commit only after everything succeeded.
    this.ir = _deepFreeze(_detach(id.ir));
    this.compilationFingerprint = id.compilationFingerprint;
    this.dependencyFingerprint = id.dependencyFingerprint;
    this.dependencyState = id.dependencyState;
    this.shell = id.shell;
    this.sessionOnly = id.sessionOnly;
    this.definition = id.definition;
    this.materializerSpec = o.materializer._spec ? _detach(o.materializer._spec) : null;   // how it was baked (null = custom baker)
    this._loadedStale = null;
    this.createdAt = Date.now(); // metadata only — never part of identity
    this._materialization = materialization;
    this._opened = false;
    this.generation++;
  }

  /**
   * @param {object} [opts]
   * @param {boolean} [opts.checkConstruction=true]  false = fast path: compares only
   *   the dependency shell hash, without rebuilding IR.
   * @returns {{status:'valid'|'stale', reasons:string[]}}
   */
  status(context, { checkConstruction = true } = {}) {
    if (this._opened) return { status: 'stale', reasons: ['opened'] };
    if (this._loadedStale) return { status: 'stale', reasons: [...this._loadedStale] };
    const reasons = [];
    try {
      if (checkConstruction) {
        const cur = identify(this.nodeId, context);
        if (cur.compilationFingerprint !== this.compilationFingerprint) reasons.push('construction');
        if (cur.dependencyState !== this.dependencyState) reasons.push('dependencies');
      } else if (context.shellState(this.nodeId) !== this.shell) {
        reasons.push('dependencies');
      }
    } catch (e) {
      // An unresolved dependency must make the Macro stale, never silently valid.
      reasons.push(`unresolved: ${e.message}`);
    }
    return { status: reasons.length ? 'stale' : 'valid', reasons };
  }

  /** @param {{onStale?: 'throw'|'rebake'|'useFrozen'}} [opts] — default 'throw': no silent stale reuse. */
  materialize(context, { onStale = 'throw' } = {}) {
    const report = this.status(context);
    if (report.status === 'valid') return this._materialization;
    if (onStale === 'rebake') return this.rebake(context);
    if (onStale === 'useFrozen') return this._materialization; // caller explicitly accepted stale data
    throw new StaleMacroError(report);
  }

  rebake(context) {
    this._bake(context);
    return this._materialization;
  }

  /**
   * Turns this Macro into plain storable pieces, or says why it cannot be stored.
   *   library  = what identifies the frozen result and could be shared between documents (construction + how it was baked)
   *   instance = facts about THIS document's copy (the check-codes used to detect staleness)
   *   data     = the baked numbers
   */
  toRecord() {
    if (!this.definition) return { ok: false, reason: 'its construction was not written out as plain data' };
    if (!this.materializerSpec) return { ok: false, reason: 'it was baked by a custom function (custom baker) that cannot be stored' };
    const grid = this._materialization && this._materialization._grid;
    if (this.materializerSpec.kind !== 'grid' || !grid) return { ok: false, reason: `its baked result is of a kind (${this.materializerSpec.kind}) that cannot be stored yet` };
    return {
      ok: true,
      library: {
        schema: 1, definition: this.definition, materializer: this.materializerSpec,
        options: { allowAnimated: !!this._options.allowAnimated, allowSessionOnly: !!this._options.allowSessionOnly },
      },
      instance: {
        codes: {
          compilationFingerprint: this.compilationFingerprint, dependencyFingerprint: this.dependencyFingerprint,
          dependencyState: this.dependencyState, shell: this.shell, sessionOnly: this.sessionOnly,
        },
        generation: this.generation, createdAt: this.createdAt, opened: this._opened,
      },
      data: grid.data,
    };
  }

  /** Rebuilds a Macro from stored pieces (see toRecord). Whether it is still valid is decided afterwards by status(). */
  static fromRecord(nodeId, library, instance, data) {
    const spec = library.materializer;
    if (!spec || spec.kind !== 'grid') throw new Error(`Macro.fromRecord: unsupported baked kind '${spec && spec.kind}'`);
    const m = new Macro(nodeId, { ...(library.options || {}), materializer: gridMaterializer({ bounds: spec.bounds, resolution: spec.resolution }) });
    m.definition = library.definition;
    m.materializerSpec = _detach(spec);
    m.compilationFingerprint = instance.codes.compilationFingerprint;
    m.dependencyFingerprint = instance.codes.dependencyFingerprint;
    m.dependencyState = instance.codes.dependencyState;
    m.shell = instance.codes.shell;
    m.sessionOnly = !!instance.codes.sessionOnly;
    m.createdAt = instance.createdAt;
    m.generation = instance.generation || 1;
    m.ir = null;                                   // not stored: it is rebuilt from the live graph when needed
    m._materialization = gridEvaluatorFromData({ bounds: spec.bounds, resolution: spec.resolution, data });
    m._opened = !!instance.opened;
    m._loadedStale = m.sessionOnly ? ['it contains opaque parts, so its identity cannot be verified after a reload'] : null;
    m.restored = true;
    return m;
  }

  /** V1: marks the materialization non-authoritative and returns the live construction handle. */
  open() {
    this._opened = true;
    return { nodeId: this.nodeId, ir: this.ir };
  }
}

/**
 * Builds the evaluator of a baked grid from its numbers alone. It is used right after baking AND when a stored Macro is
 * loaded, so a restored Macro gives exactly the same answers. The evaluator carries `_grid` so it can be stored.
 * Approximate (features thinner than a cell are smoothed). Outside the bounds it returns the grid value at the clamped
 * point + distance to the box.
 */
export function gridEvaluatorFromData({ bounds, resolution, data }) {
  const [x0, y0, z0, x1, y1, z1] = bounds;
  const n = resolution, N = n + 1;
  const grid = data instanceof Float32Array ? data : new Float32Array(data);
  if (grid.length !== N * N * N) throw new Error(`gridEvaluatorFromData: expected ${N * N * N} numbers, got ${grid.length}`);
  const dx = (x1 - x0) / n, dy = (y1 - y0) / n, dz = (z1 - z0) / n;
  const at = (i, j, k) => grid[(k * N + j) * N + i];
  const evaluate = (p) => {
    const cx = Math.min(x1, Math.max(x0, p.x));
    const cy = Math.min(y1, Math.max(y0, p.y));
    const cz = Math.min(z1, Math.max(z0, p.z || 0));
    const fx = (cx - x0) / dx, fy = (cy - y0) / dy, fz = (cz - z0) / dz;
    const i = Math.min(n - 1, Math.floor(fx)), j = Math.min(n - 1, Math.floor(fy)), k = Math.min(n - 1, Math.floor(fz));
    const tx = fx - i, ty = fy - j, tz = fz - k;
    const lerp = (a, b, t) => a + (b - a) * t;
    const c00 = lerp(at(i, j, k), at(i + 1, j, k), tx),         c10 = lerp(at(i, j + 1, k), at(i + 1, j + 1, k), tx);
    const c01 = lerp(at(i, j, k + 1), at(i + 1, j, k + 1), tx), c11 = lerp(at(i, j + 1, k + 1), at(i + 1, j + 1, k + 1), tx);
    const v = lerp(lerp(c00, c10, ty), lerp(c01, c11, ty), tz);
    return v + Math.hypot(p.x - cx, p.y - cy, (p.z || 0) - cz);
  };
  evaluate._grid = { bounds: [...bounds], resolution, data: grid };
  return evaluate;
}

/** A simple, general materializer: samples the SDF onto a regular grid (see gridEvaluatorFromData). `_spec` says how it was made, so it can be stored. */
export function gridMaterializer({ bounds, resolution = 32 }) {
  const mat = (sdf) => {
    const [x0, y0, z0, x1, y1, z1] = bounds;
    const n = resolution, N = n + 1;
    const dx = (x1 - x0) / n, dy = (y1 - y0) / n, dz = (z1 - z0) / n;
    const data = new Float32Array(N * N * N);
    for (let k = 0; k < N; k++) for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      data[(k * N + j) * N + i] = sdf({ x: x0 + i * dx, y: y0 + j * dy, z: z0 + k * dz });
    }
    return gridEvaluatorFromData({ bounds, resolution, data });
  };
  mat._spec = { kind: 'grid', bounds: [...bounds], resolution };
  return mat;
}