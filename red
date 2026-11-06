window.isolineAnalysisTest = async function (opts = {}) {
  const o = { balls: 220, points: 24, ...opts };
  const sm = window._sceneManager, graph = window._stateStore.nodeGraph, ev = sm.evaluator, API = window._isolineImport;
  if (!API || !API.analyzeField) { console.error('Apply the edits and reload the page (window._isolineImport.analyzeField is missing).'); return; }

  const LOG = console.log.bind(console);
  const quiet = { log: console.log, info: console.info, debug: console.debug, trace: console.trace };
  const origConsoleError = console.error;
  const pageErrors = [];
  console.log = console.info = console.debug = console.trace = () => {};
  console.error = (...a) => { pageErrors.push(a.map(String).join(' ').slice(0, 300)); origConsoleError.apply(console, a); };
  const onWinErr = (e) => pageErrors.push(String(e.message || e).slice(0, 300));
  window.addEventListener('error', onWinErr);

  const results = [];
  const report = (ok, label, detail = '') => { results.push({ label, pass: !!ok }); LOG(`${ok ? '✅' : '❌'} ${label}${detail ? ' — ' + detail : ''}`); };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const banner = document.createElement('div');
  banner.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:100000;max-width:640px;padding:10px 14px;background:rgba(20,20,30,0.93);color:#fff;font:13px/1.45 system-ui,sans-serif;border:1px solid #999;border-radius:6px;pointer-events:none';
  document.body.appendChild(banner);

  const makeRng = (seed) => { let s = (seed >>> 0) || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; };
  const saved = { graph: graph.serialize(), time: ev._time };

  // ── scene builder ──
  const make = () => {
    graph.clear(); ev.invalidate();
    const out = sm._ensureOutputNode();
    return {
      out,
      add: (type, params = {}, transform = null) => graph.addNode(type, params, { x: 0, y: 0 }, null, transform),
      link: (from, fromPort, to, toPort) => graph.addEdge(from.id, fromPort, to.id, toPort),
      send: (n, port = 'sdf') => graph.addEdge(n.id, port, out.id, 'sdf'),
    };
  };
  const paint = () => ({ enabled: true, mode: 'euclidean', falloffRadius: 0.6, normalThreshold: -1, strokeBreaks: [], strokeLengths: [],
    samples: [{ x: 1.0, y: 0, z: 0, nx: 1, ny: 0, nz: 0, w: 1 }, { x: 1.0, y: 0.5, z: 0, nx: 1, ny: 0, nz: 0, w: 1 }] });
  const T0 = { posX: 0.35, posY: -0.25, posZ: 0.2, rotateX: 0.5, rotateY: 0.3, rotateZ: 0.2, scale: 1.3 };

  // ── the scene list ──
  const scenes = [];
  const S = (name, expect, build, extra = {}) => scenes.push({ name, expect, build, ...extra });

  const prim = (type, params) => S(`shape: ${type}, moved, turned and scaled`, 'proven', (b) => b.send(b.add(type, params, T0)));
  prim('sphere', { radius: 1.3 });
  prim('box', { width: 2, height: 1.4, depth: 1.8, cornerRounding: 0.1 });
  prim('cylinder', { radius: 0.9, height: 2, capped: 'yes', cornerRounding: 0.05 });
  prim('cylinder', { radius: 0.9, height: 2, capped: 'no', cornerRounding: 0 });
  prim('capsule', { radius: 0.5, height: 2 });
  prim('torus', { majorRadius: 1.4, minorRadius: 0.45 });
  prim('cone', { radius: 1, height: 2 });
  prim('plane', { nx: 0.3, ny: 1, nz: 0.2, offset: 0.4 });
  prim('circle', { radius: 1.1 });
  prim('regularPolygon', { sides: 6, size: 1.2 });
  prim('polytope', { vertices: '[[-1,-1],[1,-1],[0.4,1.2],[-1,1]]' });
  prim('lineSegment', { x1: -1, y1: -0.5, x2: 1, y2: 0.6 });
  prim('triangle', { size: 1.3, cornerRounding: 0.1 });
  prim('arc', { radius: 1.4, startAngle: 0, endAngle: 3.14, segments: 12 });

  const mapperScene = (name, make2, extra = {}) => S(`mapper: ${name}`, 'proven', (b) => {
    const sph = b.add('sphere', { radius: 1.1 }, extra.transform || null);
    if (extra.mask) sph.mask = paint();
    b.link(make2(b), 'mapper', sph, 'mapper'); b.send(sph);
  }, extra);
  const POLY = { c0: 0.05, c1: 1.2, c2: 0.6, c3: -0.4, band: 1.5 };
  const SIN = { a: 0.3, b: 5, c: 0.4, e: 0.05, band: 1.5, animated: 'no', speed: 0.8 };
  mapperScene('polynomial', (b) => b.add('polynomialMapper', POLY));
  mapperScene('sinusoidal', (b) => b.add('sinusoidalMapper', SIN));
  mapperScene('sinusoidal, animated', (b) => b.add('sinusoidalMapper', { ...SIN, animated: 'yes' }), { time: 0.9 });
  mapperScene('exponential', (b) => b.add('exponentialMapper', { a: 0.5, b: 0.8, c: -0.3 }));
  mapperScene('logarithmic', (b) => b.add('logarithmicMapper', { a: 0.5, b: 1, c: 1, e: 0 }));
  mapperScene('power, b = 2', (b) => b.add('powerMapper', { a: 1, b: 2, c: 0 }));
  mapperScene('power, b = 0.5', (b) => b.add('powerMapper', { a: 1, b: 0.5, c: 0 }));
  mapperScene('periodic', (b) => { const m = b.add('periodicMapper', { period: 1.5 }); b.link(b.add('sinusoidalMapper', SIN), 'mapper', m, 'base'); return m; });
  mapperScene('temporal', (b) => { const m = b.add('temporalMapper', { frequency: 1, amplitude: 0.5 }); b.link(b.add('polynomialMapper', POLY), 'mapper', m, 'base'); return m; }, { time: 0.3 });
  mapperScene('recursive', (b) => { const m = b.add('recursiveMapper', { iterations: 3, strength: 0.5 }); b.link(b.add('polynomialMapper', POLY), 'mapper', m, 'base'); return m; });
  mapperScene('blended', (b) => { const m = b.add('blendedMapper', { blendFactor: 0.4 }); b.link(b.add('polynomialMapper', POLY), 'mapper', m, 'mapperA'); b.link(b.add('sinusoidalMapper', SIN), 'mapper', m, 'mapperB'); return m; });
  for (const comb of ['add', 'subtract', 'multiply', 'divide', 'min', 'max']) {
    mapperScene(`composite, ${comb}`, (b) => { const m = b.add('compositeMapper', { combiner: comb }); b.link(b.add('polynomialMapper', POLY), 'mapper', m, 'mapperA'); b.link(b.add('sinusoidalMapper', SIN), 'mapper', m, 'mapperB'); return m; });
  }
  mapperScene('polynomial with a painted region and a scaled block', (b) => b.add('polynomialMapper', POLY), { mask: true, transform: { scale: 1.4, posX: 0.2 } });

  const blendScene = (type, params, expect, extra = {}) => S(`blend: ${type} ${JSON.stringify(params)}`, expect, (b) => {
    const A = b.add('sphere', { radius: 1.2 }, { posX: 0.4 });
    const B = b.add('box', { width: 1.6, height: 1.2, depth: 1.4, cornerRounding: 0 }, { posX: -0.5, posY: 0.2, rotateZ: 0.4 });
    if (extra.mask) A.mask = paint();
    const N = b.add(type, params);
    b.link(A, 'sdf', N, 'sdfA'); b.link(B, 'sdf', N, 'sdfB'); b.send(N, 'result');
  }, extra);
  for (const s of [0, 1, 8, 32]) blendScene('rUnion', { smoothness: s, maskFrom: 'none' }, 'proven');
  blendScene('rIntersection', { smoothness: 8, maskFrom: 'none' }, 'proven');
  blendScene('rDifference', { smoothness: 8, maskFrom: 'none' }, 'proven');
  blendScene('rDifference', { smoothness: 1, maskFrom: 'none' }, 'proven');
  blendScene('rBlend', { operation: 'difference', smoothness: 3, maskFrom: 'none' }, 'proven');
  blendScene('schurBlend', { operation: 'union', smoothness: 8, isoOffset: 0.15 }, 'proven');
  blendScene('schurBlend', { operation: 'difference', smoothness: 8, isoOffset: 0.15 }, 'proven');
  blendScene('morphBlend', { t: 0.3, animated: 'no', speed: 0.8, maskFrom: 'none' }, 'proven');
  blendScene('morphBlend', { t: 0.3, animated: 'yes', speed: 0.8, maskFrom: 'none' }, 'proven', { time: 0.7 });
  blendScene('rUnion', { smoothness: 8, maskFrom: 'sdfA' }, 'proven', { mask: true });
  blendScene('rUnion', { smoothness: 0.5, maskFrom: 'none' }, 'notGuaranteed');

  for (const lat of ['square', 'hexagonal', 'triangular', 'brick']) for (const ext of ['infinite', 'finite']) {
    S(`tiling: ${lat}, ${ext} (the base shape crosses the cell borders)`, 'proven', (b) => {
      const base = b.add('box', { width: 1.6, height: 1.0, depth: 1.2, cornerRounding: 0 }, { posX: 0.6, posY: 0.3 });
      const t = b.add('tilingNode', { lattice: lat, periodX: 2.2, periodY: 2.0, periodZ: 2.5, offsetX: 0.15, offsetY: -0.1, isoOffset: 0, extent: ext, countX: 3, countY: 3, countZ: 2 });
      b.link(base, 'sdf', t, 'sdf'); b.send(t, 'result');
    });
  }
  S('tiling: square, infinite, with its own turn and scale and a boundary offset', 'proven', (b) => {
    const base = b.add('sphere', { radius: 0.9 }, { posX: 0.5 });
    const t = b.add('tilingNode', { lattice: 'square', periodX: 2.4, periodY: 2.4, periodZ: 3, offsetX: 0, offsetY: 0, isoOffset: 0.15, extent: 'infinite', countX: 3, countY: 3, countZ: 1 }, { rotateZ: 0.4, scale: 0.8, posX: 0.3 });
    b.link(base, 'sdf', t, 'sdf'); b.send(t, 'result');
  });

  S('repeat', 'proven', (b) => { const n = b.add('repeatNode', { countX: 3, countY: 2, countZ: 2, spacingX: 2.4, spacingY: 2, spacingZ: 2.2 }); b.link(b.add('box', { width: 1.2, height: 1, depth: 1, cornerRounding: 0 }, { posX: 0.3 }), 'sdf', n, 'sdf'); b.send(n, 'result'); });
  S('position / orient', 'proven', (b) => { const n = b.add('transform3DNode', { posX: 0.5, posY: -0.4, posZ: 0.3, rotateX: 0.4, rotateY: 0.7, rotateZ: 0.1 }); b.link(b.add('box', { width: 2, height: 1, depth: 1.4, cornerRounding: 0 }), 'sdf', n, 'sdf'); b.send(n, 'result'); });
  S('twist', 'proven', (b) => { const n = b.add('twistNode', { strength: 0.9 }); b.link(b.add('box', { width: 1.2, height: 3, depth: 1.2, cornerRounding: 0 }, { posX: 0.4 }), 'sdf', n, 'sdf'); b.send(n, 'result'); });
  S('bend', 'proven', (b) => { const n = b.add('bendNode', { strength: 0.4 }); b.link(b.add('box', { width: 3, height: 1, depth: 1.2, cornerRounding: 0 }, { posY: 0.3 }), 'sdf', n, 'sdf'); b.send(n, 'result'); });
  S('noise', 'proven', (b) => { const n = b.add('noiseDisplaceNode', { amplitude: 0.25, frequency: 4, animated: 'no', speed: 0.4, useMaskFromInput: 'no' }); b.link(b.add('sphere', { radius: 1.2 }), 'sdf', n, 'sdf'); b.send(n, 'result'); });
  S('noise, animated', 'proven', (b) => { const n = b.add('noiseDisplaceNode', { amplitude: 0.25, frequency: 4, animated: 'yes', speed: 0.4, useMaskFromInput: 'no' }); b.link(b.add('sphere', { radius: 1.2 }), 'sdf', n, 'sdf'); b.send(n, 'result'); }, { time: 0.6 });
  S('noise, confined to a painted region', 'proven', (b) => { const s = b.add('sphere', { radius: 1.2 }); s.mask = paint(); const n = b.add('noiseDisplaceNode', { amplitude: 0.25, frequency: 4, animated: 'no', speed: 0.4, useMaskFromInput: 'yes' }); b.link(s, 'sdf', n, 'sdf'); b.send(n, 'result'); });
  S('output placement (the whole scene moved and turned)', 'proven', (b) => {
    b.send(b.add('sphere', { radius: 1.1 }, { posX: 0.5 }));
    graph.updateNodeParam(b.out.id, 'posX', 0.6); graph.updateNodeParam(b.out.id, 'rotateY', 0.5); graph.updateNodeParam(b.out.id, 'rotateX', 0.3);
  });
  S('two shapes into the Output node (combined with min)', 'proven', (b) => { b.send(b.add('sphere', { radius: 1 }, { posX: -1 })); b.send(b.add('box', { width: 1.4, height: 1.4, depth: 1.4, cornerRounding: 0 }, { posX: 1.2 })); });

  S('decoration (embed): estimated inside its region, host label outside', 'estimated', (b) => {
    const host = b.add('sphere', { radius: 1.4 }), guest = b.add('sphere', { radius: 0.35 });
    const e = b.add('embedNode', { operation: 'emboss', width: 0.06, anchorX: 0, anchorY: 1.4, anchorZ: 0, regionSize: 0.7, depth: 0.3, edgeSoftness: 0.25, seamSmoothness: 0, regionId: 0, guestConfigs: [] });
    b.link(host, 'sdf', e, 'hostSdf'); b.link(guest, 'sdf', e, 'guestSdf'); b.send(e, 'result');
  }, { after: (an) => ({ ok: an.estimatedRegions.length > 0 && an.bound({ c: { x: -2.5, y: -2.5, z: -2.5 }, r: 0.2 }).label === 'proven' && an.bound({ c: { x: 0, y: 1.4, z: 0 }, r: 0.2 }).label === 'estimated',
    text: 'a ball far from the decoration is proven, a ball on it is estimated, and its region box was found' }) });
  const fallback = (name, type, params, input = 'circle', inParams = { radius: 1.1 }) => S(`not in the proof list yet: ${name}`, 'estimated', (b) => {
    const n = b.add(type, params); b.link(b.add(input, inParams), 'sdf', n, 'sdf'); b.send(n, 'result');
  });
  fallback('IFS fold', 'ifsBlend', { transformMode: 'fold2d', iterations: 3, foldRotation: 0.2, foldScale: 2, foldOffsetX: 1, foldOffsetY: 1, foldEnvelope: 1 });
  fallback('symmetry fold', 'symmetryFoldNode', { folds: 5, foldCenterX: 0, foldCenterY: 0, rotation: 0.2, reflectX: 'no', reflectY: 'no' });
  fallback('symmetry orbit', 'symmetryOrbitNode', { folds: 4, orbitCenterX: 0, orbitCenterY: 0, rotation: 0, reflectX: 'no', combiner: 'min', smoothness: 8 });
  fallback('Möbius', 'mobiusNode', { aRe: 1, aIm: 0.2, bRe: 0.3, bIm: 0, cRe: 0.1, cIm: 0, dRe: 1, dIm: 0 });
  fallback('extrude', 'extrudeNode', { height: 1.5 });
  fallback('revolve', 'revolveNode', { offset: 0.8, axis: 'Y' });
  S('a frozen part is estimated', 'estimated', (b) => { const s = b.add('sphere', { radius: 1.2 }); b.send(s); sm.freezeNode(s.id, { resolution: 12 }); });
  S('one estimated block under a proven blend makes the whole scene estimated', 'estimated', (b) => {
    const n = b.add('mobiusNode', { aRe: 1, aIm: 0.2, bRe: 0.3, bIm: 0, cRe: 0.1, cIm: 0, dRe: 1, dIm: 0 }); b.link(b.add('circle', { radius: 1.1 }), 'sdf', n, 'sdf');
    const u = b.add('rUnion', { smoothness: 8, maskFrom: 'none' }); b.link(b.add('sphere', { radius: 1 }), 'sdf', u, 'sdfA'); b.link(n, 'result', u, 'sdfB'); b.send(u, 'result');
  });

  // ── the audit: try to catch the analysis lying ──
  const audit = (an, time, seed) => {
    const rng = makeRng(seed), root = ev.getRootSDF();
    const counts = { proven: 0, estimated: 0, notGuaranteed: 0 }, viol = { proven: 0, estimated: 0, notGuaranteed: 0 };
    let skipped = 0, nan = 0, first = null;
    for (let k = 0; k < o.balls; k++) {
      const c = { x: rng() * 6 - 3, y: rng() * 6 - 3, z: rng() * 6 - 3 };
      const r = Math.exp(Math.log(0.01) + rng() * (Math.log(2) - Math.log(0.01)));
      const b = an.bound({ c, r });
      counts[b.label]++;
      if (b.lo > 0 || b.hi < 0) skipped++;
      for (let i = 0; i <= o.points; i++) {
        let p = c;
        if (i > 0) { let dx = rng() * 2 - 1, dy = rng() * 2 - 1, dz = rng() * 2 - 1; const l = Math.hypot(dx, dy, dz) || 1, rad = r * Math.cbrt(rng()); p = { x: c.x + dx / l * rad, y: c.y + dy / l * rad, z: c.z + dz / l * rad }; }
        const v = root(p, [], time);
        if (Number.isNaN(v)) { nan++; continue; }
        const tol = 1e-9 * (1 + Math.abs(v));
        if (v < b.lo - tol || v > b.hi + tol) { viol[b.label]++; if (!first) first = { c, r, p, v, lo: b.lo, hi: b.hi, label: b.label }; }
      }
    }
    return { counts, viol, skipped, nan, first };
  };

  let seed = 100;
  try {
    for (const sc of scenes) {
      banner.textContent = `Testing: ${sc.name}`;
      await sleep(0);
      try {
        const b = make();
        sc.build(b);
        ev.invalidate(); ev.setTime(sc.time ?? 0);
        const an = API.analyzeField({ time: sc.time ?? 0 });
        if (!an.ok) { report(false, sc.name, an.error); continue; }
        const au = audit(an, sc.time ?? 0, seed++);
        const total = o.balls;
        const labelOk = an.label === sc.expect;
        const noLies = au.viol.proven === 0;
        const allProven = sc.expect !== 'proven' || au.counts.proven === total;
        const noNaN = sc.expect !== 'proven' || au.nan === 0;
        const ok = labelOk && noLies && allProven && noNaN;
        const detail = `label ${an.label}${labelOk ? '' : ` (expected ${sc.expect})`}; balls proven/estimated/other ${au.counts.proven}/${au.counts.estimated}/${au.counts.notGuaranteed}; ` +
          `surface ruled out in ${Math.round(100 * au.skipped / total)}% of balls; wrong "proven" answers ${au.viol.proven}` +
          (au.viol.estimated ? `; the estimate was exceeded ${au.viol.estimated} times` : '') + (au.nan ? `; ${au.nan} NaN values` : '');
        report(ok, sc.name, ok ? detail : detail + (au.first ? ` | first lie: ball r=${au.first.r.toFixed(3)} claimed [${au.first.lo.toFixed(3)}, ${au.first.hi.toFixed(3)}] but the field is ${au.first.v.toFixed(3)} (${au.first.label})` : ''));
        if (sc.after) { const r2 = sc.after(an); report(r2.ok, `${sc.name}: ${r2.text}`); }
      } catch (e) { report(false, sc.name, `crashed: ${e.message}`); origConsoleError.call(console, e); }
    }

    // ── report-level checks ──
    banner.textContent = 'Testing: report-level checks';
    const b = make(); const sph = b.add('sphere', { radius: 1 }); const n2 = b.add('noiseDisplaceNode', { amplitude: 0.2, frequency: 3, animated: 'no', speed: 0.4, useMaskFromInput: 'no' });
    b.link(sph, 'sdf', n2, 'sdf'); b.send(n2, 'result'); ev.invalidate();
    const before = JSON.stringify(graph.serialize());
    const a1 = API.analyzeField(), a2 = API.analyzeField();
    const after = JSON.stringify(graph.serialize());
    const probe = (an) => JSON.stringify([0, 1, 2, 3, 4, 5].map(i => an.bound({ c: { x: i - 2.5, y: 0.3 * i, z: -0.2 * i }, r: 0.1 * (i + 1) })));
    report(before === after, 'Analysing does not change the scene');
    report(probe(a1) === probe(a2) && JSON.stringify(a1.nodes) === JSON.stringify(a2.nodes), 'Analysing twice gives identical answers');
    report(a1.summary.proven + a1.summary.estimated + a1.summary.notGuaranteed === a1.nodes.length && a1.nodes.length === 2, 'The summary counts add up to the number of blocks (sphere and noise = 2)');
    report(a1.region.source === 'output' && a1.region.min[0] === -4 && a1.region.max[2] === 4, 'The default export region is the Output node\'s bounds');
    report(API.analyzeField({ region: { min: [-1, -1, -1], max: [1, 1, 1] } }).region.source === 'user', 'A region given by the caller is used and labelled as the user\'s');
    report(a1.notes.some(x => /noise/.test(x.note)), 'The noise block leaves a plain-language note in the report');
    graph.clear(); ev.invalidate();
    const none = API.analyzeField();
    report(none.ok === false && /Output/.test(none.error), 'A scene without an Output node is refused with a clear message');
  } finally {
    banner.remove();
    try { graph.clear(); graph.deserialize(saved.graph); ev.setTime(saved.time); ev.invalidate(); sm._refreshView(); } catch (e) { origConsoleError.call(console, 'Could not restore the scene:', e.message); }
    window.removeEventListener('error', onWinErr);
    console.error = origConsoleError;
    console.log = quiet.log; console.info = quiet.info; console.debug = quiet.debug; console.trace = quiet.trace;
  }
  report(pageErrors.length === 0, `No console errors or uncaught exceptions during the run${pageErrors.length ? ': ' + pageErrors.slice(0, 3).join(' | ') : ''}`);
  const passed = results.filter(r => r.pass).length;
  console.log(`\n=== isolineAnalysisTest: ${passed}/${results.length} passed ===`);
  return { passed, total: results.length };
};
await window.isolineAnalysisTest();