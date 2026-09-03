// src/animation/AnimationPortal.js
//
// ── Purpose ──────────────────────────────────────────────────────────────
// Single surface through which the UI (NodeCard, NodeCanvas) interacts
// with every "animatable" node type — currently sinusoidalMapper (Wave),
// morphBlend (Morph), noiseDisplaceNode (Noise). Replaces two things that
// used to be hardcoded per-type in the UI layer:
//   1. NodeCanvas._toggleFreezeVaryNode's three if/else branches for
//      Freeze/Explore math.
//   2. NodeCard's implicit "show every NodeSpec param for this node" —
//      for a portal-backed node, the Basic-tier view now shows exactly
//      ONE control (whichever the portal names as primary) plus the
//      Freeze/Explore button; the rest of that node's parameter list
//      moves behind the existing Advanced-tier toggle.
//
// ── Why this is designed for a GROWING registry, not just 3 entries ───────
// The roadmap already names concrete future members: Dimensional Bridges'
// λ(t) traversal, animated tiling/symmetry parameters, curvature-driven
// deformation ("Panimation" in the Differential Frame doc). Consequences
// for THIS file's design:
//   - Registration is by node TYPE STRING, in a plain Map, populated by
//     calls at the bottom of this file — adding a portal is "write one
//     class + one registerAnimationPortal() call", never a NodeCanvas or
//     NodeCard edit.
//   - The contract is intentionally SMALL: 3 evaluation methods
//     (sampleAt/freeze/resume) that everything depends on, plus 2
//     OPTIONAL UI hooks (primaryControl/describe). A portal that only
//     implements the first 3 still works correctly everywhere except the
//     Basic-tier single-control view, which falls back to the node's
//     full param list rather than breaking.
//   - Nothing here assumes exactly one portal per "kind" of animation —
//     there is no shared base-class requirement beyond AnimationPortal
//     itself, and no assumption that portal classes correspond 1:1 with
//     UI vocabulary (a future "Pattern Evolution" node could reuse
//     MorphPortal's math wholesale if its formula happens to match).
//   - Explicitly OUT of scope for now: a portal that doesn't correspond
//     to a single node instance (e.g. a future bridge λ(t) spanning a
//     multi-node construct). That likely needs a second registration
//     axis, not a forced fit into this Map — don't guess that shape now.
//
// ── Adding a new portal — checklist ────────────────────────────────────────
//   1. Identify the ONE scalar that fully parameterizes the node's live
//      animated formula — it's almost never the field the UI shows the
//      user (see MorphPortal's comment: user-facing `t` is NOT it,
//      `angle` is).
//   2. Implement sampleAt/freeze/resume against that scalar.
//   3. Run testPortalContinuity (portalTestKit.js) across a spread of
//      freeze times BEFORE wiring it into the UI.
//   4. Optionally implement primaryControl()/describe() for the
//      consolidated Basic-tier control — omit either and the safe
//      fallback (full param list / no status line) applies.
//   5. Add the class + one registerAnimationPortal(...) call at the
//      bottom of this file.
//
// ── Contract invariants (tested by portalTestKit.js) ───────────────────────
//   sampleAt(freeze(p, t), t)                   === sampleAt(p, t)   — no jump on freeze
//   sampleAt(resume(freeze(p,t),t), t)            === sampleAt(p, t)   — no jump on resume
//   d/dt sampleAt(resume(freeze(p,t),t),·) at t  === d/dt sampleAt(p,·) at t — no velocity kink
// ─────────────────────────────────────────────────────────────────────────

export class AnimationPortal {
  static nodeType = null; // set by subclasses — diagnostics only

  /**
   * The single scalar that fully parameterizes this node's live animated
   * formula at `time`. Pure — no mutation. NOT necessarily anything the
   * user sees directly.
   */
  sampleAt(params, time) {
    throw new Error(`${this.constructor.name}.sampleAt() not implemented`);
  }

  /**
   * @returns {object} params PATCH (merge into node.params) capturing the
   *   current animated state as static values, `animated:'no'` included,
   *   with zero jump versus what was on screen.
   */
  freeze(params, time) {
    throw new Error(`${this.constructor.name}.freeze() not implemented`);
  }

  /**
   * @returns {object} params PATCH, `animated:'yes'` included, such that
   *   sampleAt(resumedParams, time) reproduces the frozen state EXACTLY —
   *   in both value AND first derivative.
   */
  resume(params, time) {
    throw new Error(`${this.constructor.name}.resume() not implemented`);
  }

  /**
   * The ONE control worth surfacing in the Basic-tier card view instead
   * of this node's full NodeSpec parameter list. Return null if nothing
   * is worth singling out — NodeCard then falls back to the full list.
   * @returns {{paramName:string, label:string, value:number, min:number,
   *   max:number, step:number, hint?:string}|null}
   */
  primaryControl(params) {
    return null;
  }

  /**
   * Short, human-readable current-state summary ("rippling", "frozen")
   * for a one-line status instead of a raw value dump. Return null for
   * no status line.
   * @returns {string|null}
   */
  describe(params) {
    return null;
  }
}

// node type string → AnimationPortal instance. NodeCanvas/NodeCard read
// ONLY this map via getAnimationPortal() — neither imports a portal class
// directly, so adding/removing a portal never touches either file.
export const ANIMATION_PORTALS = new Map();

export function registerAnimationPortal(nodeType, portal) {
  ANIMATION_PORTALS.set(nodeType, portal);
}

export function getAnimationPortal(nodeType) {
  return ANIMATION_PORTALS.get(nodeType) || null;
}

// ─────────────────────────────────────────────────────────────────────────
// Portal implementations — one class per animatable node type, registered
// at the bottom of this file. Kept in this ONE file deliberately: each is
// small, none has any existence independent of this concern, and
// splitting into separate files bought no isolation benefit while adding
// navigation overhead. Revisit (split into a portals/ directory) only
// once this file's implementations section itself becomes hard to scan —
// not merely once there's more than one.
// ─────────────────────────────────────────────────────────────────────────

/**
 * sinusoidalMapper ("Wave"). Live formula (GLSLEvaluator/NodeEvaluator):
 *   phase = c + sin(time * speed) * PI
 * `phase` is the tracked scalar. The formula is additive in `c`, so
 * freeze/resume is exact in both value and derivative automatically — no
 * direction ambiguity is possible here (contrast MorphPortal below).
 */
class SinusoidalPortal extends AnimationPortal {
  static nodeType = 'sinusoidalMapper';

  sampleAt(params, time) {
    // FIX: when NOT animated, the real evaluator renders `c` directly —
    // no time term. `c` already has the frozen phase baked into it by
    // freeze() below, so unconditionally adding sin(time*speed)*PI here
    // (as the previous version did) double-counted it, which is exactly
    // what the portal test kit's "no jump on freeze" check caught: this
    // branch was silently wrong for any call made against FROZEN params,
    // even though freeze()/resume() themselves never happened to trigger
    // it in production (they only call sampleAt while animated:'yes').
    if (params.animated !== 'yes') return params.c ?? 0;
    const speed = params.speed ?? 0.8;
    const c = params.c ?? 0;
    return c + Math.sin(time * speed) * Math.PI;
  }

  freeze(params, time) {
    return { c: this.sampleAt(params, time), animated: 'no' };
  }

  resume(params, time) {
    const speed = params.speed ?? 0.8;
    const frozenPhase = params.c ?? 0;
    return { c: frozenPhase - Math.sin(time * speed) * Math.PI, animated: 'yes' };
  }

  primaryControl(params) {
    return {
      paramName: 'speed', label: 'Speed',
      value: params.speed ?? 0.8, min: 0, max: 3, step: 0.05,
      hint: 'How fast the ripple pulses.',
    };
  }

  describe(params) {
    return params.animated === 'yes' ? 'rippling' : 'frozen';
  }
}

/**
 * morphBlend ("Morph"). Live formula:
 *   angle = time * speed + morphPhaseOffset
 *   t     = (sin(angle) + 1) / 2
 * `angle` (NOT the user-facing `t`) is the tracked scalar — `t` alone is
 * not invertible (asin has two branches per period; freezing on the
 * descending half of the curve and resuming via a naive asin-backsolve
 * always resumed ascending regardless of actual direction — a real,
 * measured velocity discontinuity). Freezing persists the raw angle
 * (`frozenAngle`) alongside the derived `t`, so resume reconstructs an
 * exact phaseOffset with no branch ambiguity.
 */
class MorphPortal extends AnimationPortal {
  static nodeType = 'morphBlend';

  _angleAt(params, time) {
    const speed = params.speed ?? 0.8;
    return time * speed + (params.morphPhaseOffset ?? 0);
  }

  sampleAt(params, time) {
    return this._angleAt(params, time);
  }

  freeze(params, time) {
    const angle = this._angleAt(params, time);
    return {
      t: (Math.sin(angle) + 1) / 2,
      frozenAngle: angle, // persisted so resume() never needs asin
      animated: 'no',
    };
  }

  resume(params, time) {
    const speed = params.speed ?? 0.8;
    const frozenAngle = params.frozenAngle ?? 0;
    return { morphPhaseOffset: frozenAngle - time * speed, animated: 'yes' };
  }

  primaryControl(params) {
    return {
      paramName: 'speed', label: 'Speed',
      value: params.speed ?? 0.8, min: 0, max: 3, step: 0.05,
      hint: 'How fast the shape morphs back and forth.',
    };
  }

  describe(params) {
    return params.animated === 'yes' ? 'morphing' : 'frozen';
  }
}

/**
 * noiseDisplaceNode ("Noise"). Live formula:
 *   timeOffset = frozenOffset + (time - resumedAtTime) * speed
 * Already ADDITIVE by construction (unlike the two periodic formulas
 * above) — the one node type that never had a continuity bug. Freezing
 * bakes the accumulated offset; resuming records the absolute time
 * resumption happened at, so the live term restarts at exactly zero
 * rather than jumping to "whatever the clock reads now".
 */
class NoisePortal extends AnimationPortal {
  static nodeType = 'noiseDisplaceNode';

  sampleAt(params, time) {
    // FIX: same bug shape as SinusoidalPortal above — when NOT animated,
    // the real evaluator renders frozenOffset directly, no elapsed-time
    // term. frozenOffset already contains the frozen value; adding
    // (time-resumedAtTime)*speed unconditionally double-counted it.
    if (params.animated !== 'yes') return params.frozenOffset ?? 0;
    const speed = params.speed ?? 0.4;
    const resumedAtTime = params.resumedAtTime ?? 0;
    const frozenOffset = params.frozenOffset ?? 0;
    return frozenOffset + (time - resumedAtTime) * speed;
  }

  freeze(params, time) {
    return { frozenOffset: this.sampleAt(params, time), animated: 'no' };
  }

  resume(params, time) {
    return { resumedAtTime: time, animated: 'yes' };
  }

  primaryControl(params) {
    // 'amplitude' rather than 'speed' — more perceptually meaningful to
    // someone turning noise up/down than the rate at which it drifts.
    return {
      paramName: 'amplitude', label: 'Amount',
      value: params.amplitude ?? 0.3, min: 0, max: 2, step: 0.01,
      hint: 'How bumpy the surface looks.',
    };
  }

  describe(params) {
    return params.animated === 'yes' ? 'rippling' : 'frozen';
  }
}

registerAnimationPortal('sinusoidalMapper', new SinusoidalPortal());
registerAnimationPortal('morphBlend', new MorphPortal());
registerAnimationPortal('noiseDisplaceNode', new NoisePortal());