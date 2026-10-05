(async function task4GpuGate() {
  // ── Config ────────────────────────────────────────────────────────────
  const CFG = {
    size: 384,
    EPS: 4,            // per-channel tolerance, 0-255 units
    LARGE: 32,         // "large error" threshold
    maxFracOverEps: 0.002,    // gate: <=0.2% of pixels above EPS
    maxFracOverLarge: 0.0002, // gate: <=0.02% of pixels above LARGE
  };

  const sm = window._sceneManager, ss = window._stateStore;
  if (!sm || !ss) { console.error('window._sceneManager not found'); return; }
  const graph = ss.nodeGraph, glsl = sm.glslEvaluator, rm = sm.rayMarchRenderer;
  const canvas = rm._canvas, gl = rm._gl;
  if (sm.isOrbitActive()) sm.stopOrbit();

  // ── Save state to restore ─────────────────────────────────────────────
  const saved = {
    mode: glsl.glslEvaluationMode,
    w: canvas.width, h: canvas.height,
    camPos: sm.camera.position.clone(), target: sm.controls.target.clone(),
    aspect: sm.camera.aspect,
  };

  // ── Cameras (position, target) ────────────────────────────────────────
  const CAMS = {
    A_default: { pos: [5, 2, 2],       tgt: [0, 0, 0] },
    B_oblique: { pos: [2.5, 3, -2],    tgt: [0, 0, 0] },
    C_closeup: { pos: [2.2, 0.4, 0.6], tgt: [1, 0, 0] },
    D_rear:    { pos: [-5, 1, 1],      tgt: [0, 0, 0] },
  };

  // ── Fixture builders ──────────────────────────────────────────────────
  const base = { operation: 'emboss', anchorX: 1, anchorY: 0, anchorZ: 0,
    regionSize: 0.6, depth: 0.3, edgeSoftness: 0.25, seamSmoothness: 0 };
  const P = (g, type, params) => g.addNode(type, params, { x: 0, y: 0 });
  const finish = (g, embed) => {
    const out = P(g, 'outputNode', {});
    g.addEdge(embed.id, 'result', out.id, 'sdf');
  };
  const arcMask = (g, sphere, n = 5) => {
    const samples = [];
    for (let i = 0; i < n; i++) {
      const a = (i / (n - 1)) * 0.6;
      samples.push({ x: Math.cos(a), y: Math.sin(a), z: 0,
        nx: Math.cos(a), ny: Math.sin(a), nz: 0,
        tx: -Math.sin(a), ty: Math.cos(a), tz: 0, bx: 0, by: 0, bz: 1, w: 1 });
    }
    g.updateNodeMask(sphere.id, 'mode', 'geodesic');
    g.updateNodeMask(sphere.id, 'samples', samples);
    g.updateNodeMask(sphere.id, 'strokeBreaks', []);
    g.updateNodeMask(sphere.id, 'strokeLengths', [0.6]);
    g.updateNodeMask(sphere.id, 'falloffRadius', 0.25);
    g.updateNodeMask(sphere.id, 'enabled', true);
  };

  const anchorEmbed = (extra = {}) => (g) => {
    const s = P(g, 'sphere', { radius: 1 });
    const b = P(g, 'box', { width: 0.3, height: 0.3, depth: 0.3 });
    const e = P(g, 'embedNode', { ...base, ...extra });
    g.addEdge(s.id, 'sdf', e.id, 'hostSdf'); g.addEdge(b.id, 'sdf', e.id, 'guestSdf');
    finish(g, e);
  };
  const maskEmbed = (extra = {}) => (g) => {
    const s = P(g, 'sphere', { radius: 1 });
    arcMask(g, s);
    const b = P(g, 'box', { width: 0.25, height: 0.25, depth: 0.25 });
    const e = P(g, 'embedNode', { ...base, ...extra });
    g.addEdge(s.id, 'sdf', e.id, 'hostSdf'); g.addEdge(b.id, 'sdf', e.id, 'guestSdf');
    finish(g, e);
  };
  const strokeRelief = (extra = {}) => (g) => {
    const s = P(g, 'sphere', { radius: 1 });
    arcMask(g, s);
    const e = P(g, 'embedNode', { ...base, width: 0.08, depth: 0.06, ...extra });
    g.addEdge(s.id, 'sdf', e.id, 'hostSdf');
    finish(g, e);
  };
  const multiGuest = () => (g) => {
    const s = P(g, 'sphere', { radius: 1 });
    const b1 = P(g, 'box', { width: 0.3, height: 0.3, depth: 0.3 });
    const b2 = P(g, 'box', { width: 0.25, height: 0.25, depth: 0.25 });
    const e = P(g, 'embedNode', { ...base, guestConfigs: [
      { mode: 'anchor', anchorX: 1, anchorY: 0, anchorZ: 0 },
      { mode: 'anchor', anchorX: 0, anchorY: 1, anchorZ: 0 },
    ] });
    g.addEdge(s.id, 'sdf', e.id, 'hostSdf');
    g.addEdge(b1.id, 'sdf', e.id, 'guestSdf'); g.addEdge(b2.id, 'sdf', e.id, 'guestSdf');
    finish(g, e);
  };
  const nested = () => (g) => {
    const s = P(g, 'sphere', { radius: 1 });
    const b1 = P(g, 'box', { width: 0.3, height: 0.3, depth: 0.3 });
    const b2 = P(g, 'box', { width: 0.25, height: 0.25, depth: 0.25 });
    const e1 = P(g, 'embedNode', { ...base });
    g.addEdge(s.id, 'sdf', e1.id, 'hostSdf'); g.addEdge(b1.id, 'sdf', e1.id, 'guestSdf');
    const e2 = P(g, 'embedNode', { ...base, operation: 'engrave', anchorX: 0, anchorY: 1, anchorZ: 0 });
    g.addEdge(e1.id, 'result', e2.id, 'hostSdf'); g.addEdge(b2.id, 'sdf', e2.id, 'guestSdf');
    finish(g, e2);
  };

  const ABC = ['A_default', 'B_oblique', 'C_closeup'];
  const FIX = [
    { name: 'anchor-emboss',  build: anchorEmbed(),                       cams: ABC, cls: 'equivalent' },
    { name: 'anchor-engrave', build: anchorEmbed({ operation: 'engrave' }), cams: ABC, cls: 'equivalent' },
    { name: 'mask-emboss',    build: maskEmbed(),                         cams: ABC, cls: 'equivalent' },
    { name: 'mask-engrave',   build: maskEmbed({ operation: 'engrave' }), cams: ABC, cls: 'equivalent' },
    { name: 'stroke-relief',  build: strokeRelief(),                      cams: ABC, cls: 'equivalent' },
    { name: 'nested',         build: nested(),                            cams: ABC, cls: 'equivalent' },
    // Legacy renders only guest 0 (documented limitation) — must differ.
    { name: 'multi-guest',    build: multiGuest(),                        cams: ABC, cls: 'knownDivergence', mustDiffer: true },
    // Antipodal probe: legacy's frame-fallback may draw a spurious mark on the far side. Informational.
    { name: 'antipodal-probe', build: anchorEmbed(),                      cams: ['D_rear'], cls: 'knownDivergence', mustDiffer: false },
  ];
  // Parameter sweep — close-up camera only.
  const SWEEP = [
    { regionSize: 0.4, depth: 0.2, edgeSoftness: 0.1, seamSmoothness: 0 },
    { regionSize: 0.8, depth: 0.35, edgeSoftness: 0.5, seamSmoothness: 1 },
    { regionSize: 0.5, depth: 0.15, edgeSoftness: 0.85, seamSmoothness: 2 },
    { regionSize: 0.3, depth: 0.4, edgeSoftness: 0.0, seamSmoothness: 0.5 },
  ];
  ['emboss', 'engrave'].forEach(op => SWEEP.forEach((sw, i) => FIX.push({
    name: `sweep-${op}-${i}`, build: anchorEmbed({ operation: op, ...sw }), cams: ['C_closeup'], cls: 'equivalent',
  })));

  // ── Rendering ─────────────────────────────────────────────────────────
  const qualityTuple = () => `${rm._maxSteps}/${rm._stepScale}/${rm._epsilon}/${rm._maxDist}`;

  function renderFrame(mode, camKey, qualitySource) {
    glsl.glslEvaluationMode = mode;
    const { source, uniforms, vecUniforms, intUniforms, rootFn } = glsl.generate(0, '3d');
    if (!source || !rootFn) throw new Error(`${mode}: generate() produced no source`);
    sm._applyRayMarchQualityForSource(qualitySource ?? source); // BEFORE compile: maxSteps is baked in
    const res = rm.compile(source);
    if (!res.ok) throw new Error(`${mode} compile failed: ${res.error}`);
    rm.setDetailScale(sm._computeEmbedDetailScale());

    canvas.width = CFG.size; canvas.height = CFG.size;
    const c = CAMS[camKey];
    sm.camera.aspect = 1; sm.camera.updateProjectionMatrix();
    sm.camera.position.set(...c.pos); sm.controls.target.set(...c.tgt);
    sm.controls.update(); sm.camera.updateMatrixWorld(true);
    rm.syncCamera(sm.camera, sm.controls);
    rm.render(uniforms, 0, vecUniforms, intUniforms);

    const buf = new Uint8Array(CFG.size * CFG.size * 4);
    gl.readPixels(0, 0, CFG.size, CFG.size, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  }

  function compare(a, b) {
    const n = a.length / 4;
    let max = 0, sum = 0, sq = 0, overEps = 0, overLarge = 0;
    for (let i = 0; i < a.length; i += 4) {
      let d = 0;
      for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a[i + k] - b[i + k]));
      max = Math.max(max, d); sum += d; sq += d * d;
      if (d > CFG.EPS) overEps++;
      if (d > CFG.LARGE) overLarge++;
    }
    return { max, mean: +(sum / n).toFixed(4), rmse: +Math.sqrt(sq / n).toFixed(4),
      fracEps: overEps / n, fracLarge: overLarge / n };
  }

  const results = [];
  let selfTestsOk = true;
  const log = (ok, msg, extra = '') => console.log(ok ? `✅ ${msg}` : `❌ ${msg} ${extra}`);

  try {
    // ── Self-tests ──────────────────────────────────────────────────────
    graph.clear(); anchorEmbed()(graph);
    const h1 = renderFrame('hseg', 'C_closeup'), h2 = renderFrame('hseg', 'C_closeup');
    const det = compare(h1, h2);
    const okDet = det.max === 0; selfTestsOk &&= okDet;
    log(okDet, 'determinism: hseg rendered twice is pixel-identical', `(max ${det.max})`);

    let lo = 255, hi = 0;
    for (let i = 0; i < h1.length; i += 4) { lo = Math.min(lo, h1[i]); hi = Math.max(hi, h1[i]); }
    const okBlank = hi - lo > 20; selfTestsOk &&= okBlank;
    log(okBlank, 'render is not blank', `(range ${lo}-${hi})`);

    graph.clear(); anchorEmbed({ operation: 'engrave' })(graph);
    const hEng = renderFrame('hseg', 'C_closeup');
    const sens = compare(h1, hEng);
    const okSens = sens.fracEps > 0.001; selfTestsOk &&= okSens;
    log(okSens, 'comparator sensitivity: emboss vs engrave differ', `(fracEps ${sens.fracEps})`);
    if (!selfTestsOk) console.warn('Self-tests failed — gate results below are NOT trustworthy.');

    // ── Corpus ──────────────────────────────────────────────────────────
    for (const fx of FIX) {
      graph.clear(); fx.build(graph);

      // Quality tier each mode would auto-select (no render needed)
      glsl.glslEvaluationMode = 'legacy'; const legacySrc = glsl.generate(0, '3d').source;
      sm._applyRayMarchQualityForSource(legacySrc); const qLegacy = qualityTuple();
      glsl.glslEvaluationMode = 'hseg'; const hsegSrc = glsl.generate(0, '3d').source;
      sm._applyRayMarchQualityForSource(hsegSrc); const qHseg = qualityTuple();
      const qualityMatch = qLegacy === qHseg;

      for (const camKey of fx.cams) {
        const imgL = renderFrame('legacy', camKey, legacySrc);  // shared quality = legacy's
        const imgH = renderFrame('hseg', camKey, legacySrc);
        const m = compare(imgL, imgH);
        const withinTol = m.fracEps <= CFG.maxFracOverEps && m.fracLarge <= CFG.maxFracOverLarge;
        let pass, note = '';
        if (fx.cls === 'equivalent') { pass = withinTol && qualityMatch; if (!qualityMatch) note = `quality tier mismatch ${qLegacy} vs ${qHseg}`; }
        else if (fx.mustDiffer) { pass = !withinTol; note = pass ? 'diverges as documented' : 'EXPECTED to differ but did not — classification stale'; }
        else { pass = true; note = withinTol ? 'no divergence observed' : 'divergence observed (informational — inspect)'; }
        results.push({ fixture: fx.name, cam: camKey, class: fx.cls, ...m,
          fracEps: +m.fracEps.toFixed(5), fracLarge: +m.fracLarge.toFixed(5), qualityMatch, pass, note });
      }
    }
  } catch (e) {
    console.error('Harness aborted:', e);
    selfTestsOk = false;
  } finally {
    // ── Restore ───────────────────────────────────────────────────────
    graph.clear();
    glsl.glslEvaluationMode = saved.mode;
    canvas.width = saved.w; canvas.height = saved.h;
    sm.camera.aspect = saved.aspect; sm.camera.updateProjectionMatrix();
    sm.camera.position.copy(saved.camPos); sm.controls.target.copy(saved.target); sm.controls.update();
    sm._lastRayMarchSource = null; sm._rayMarchDirty = true;
  }

  console.table(results);
  const gated = results.filter(r => r.class === 'equivalent');
  const gatedPass = gated.filter(r => r.pass).length;
  const otherFail = results.filter(r => r.class !== 'equivalent' && !r.pass);
  const gateOk = selfTestsOk && gatedPass === gated.length && otherFail.length === 0;
  console.log(`\n=== Task 4 GPU gate: ${gatedPass}/${gated.length} equivalent cases pass; ` +
    `${otherFail.length} divergence-classification problems; self-tests ${selfTestsOk ? 'OK' : 'FAILED'} ` +
    `=> ${gateOk ? 'GATE PASSED' : 'GATE NOT PASSED'} ===`);
  window._task4GateResults = results;
  return { gateOk, results };
})();