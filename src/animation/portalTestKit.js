// src/animation/portalTestKit.js
//
// Reusable, generic test harness for ANY registered AnimationPortal —
// checks the three invariants in AnimationPortal.js's header, without
// knowing anything node-type-specific. A new portal gets this coverage
// automatically; no new test code needed per node type.

const EPS = 1e-9;
const DT = 0.002; // small analytic derivative probe, not a real wall-clock wait

function numericDerivative(fn, t) {
  return (fn(t + DT) - fn(t - DT)) / (2 * DT);
}

/**
 * @param {AnimationPortal} portal
 * @param {object} sampleParams  Representative mid-animation params
 *   (animated:'yes' plus whatever fields the type reads).
 * @param {number} freezeTime
 */
export function testPortalContinuity(portal, sampleParams, freezeTime) {
  const checks = [];
  const check = (name, pass, detail = '') => checks.push({ name, pass, detail });

  const beforeFreeze = portal.sampleAt(sampleParams, freezeTime);
  const frozenParams = { ...sampleParams, ...portal.freeze(sampleParams, freezeTime) };
  const afterFreeze = portal.sampleAt(frozenParams, freezeTime);
  check('no jump on freeze', Math.abs(beforeFreeze - afterFreeze) < EPS, `before=${beforeFreeze} after=${afterFreeze}`);

  const resumedParams = { ...frozenParams, ...portal.resume(frozenParams, freezeTime) };
  const afterResume = portal.sampleAt(resumedParams, freezeTime);
  check('no jump on resume', Math.abs(afterFreeze - afterResume) < EPS, `frozen=${afterFreeze} resumed=${afterResume}`);

  const velBefore = numericDerivative((t) => portal.sampleAt(sampleParams, t), freezeTime);
  const velAfter = numericDerivative((t) => portal.sampleAt(resumedParams, t), freezeTime);
  check('no velocity/direction kink', Math.abs(velBefore - velAfter) < 1e-4, `before=${velBefore.toFixed(6)} after=${velAfter.toFixed(6)}`);

  return { pass: checks.every(c => c.pass), checks };
}

/** Sweeps freezeTime across a spread so one lucky/unlucky freeze instant
 * can't hide a bug (e.g. one that only shows up freezing off a turning
 * point). */
export function testPortalContinuityAcrossTimes(portal, sampleParams, times) {
  return times.map(t => ({ time: t, ...testPortalContinuity(portal, sampleParams, t) }));
}