// src/symbolic/glyphDebugView.js
//
// Console/programmatic-only debug visualization for a promoted Glyph —
// same pattern as SceneManager.showFrameFieldDebug: a throwaway overlay
// panel, no UI wiring, no persistence, deleted by closing it. Draws the
// Glyph's own normalized (u,v) geometry directly — it needs no host scene,
// no camera, no 3D projection, since a Glyph is by definition already
// flat and host-independent.
//
// Usage from the console:
//   const { showGlyphDebugView } = await import('/src/symbolic/glyphDebugView.js');
//   showGlyphDebugView(glyph, { symmetryResult });

export function showGlyphDebugView(glyph, options = {}) {
  const { symmetryResult = null, title = 'Glyph Debug View' } = options;

  document.getElementById('isoline-glyph-debug-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'isoline-glyph-debug-panel';
  panel.style.cssText = `
    position:fixed; top:60px; right:20px; width:340px;
    background:rgba(16,16,22,0.97); border:1px solid rgba(255,255,255,0.15);
    border-radius:8px; z-index:5000; font-family:sans-serif; color:#eee;
    padding:10px; box-shadow:0 8px 30px rgba(0,0,0,0.5);
  `;

  const header = document.createElement('div');
  header.style.cssText = 'display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;';
  const titleEl = document.createElement('span');
  titleEl.textContent = title;
  titleEl.style.cssText = 'font-weight:600; font-size:13px;';
  const closeBtn = document.createElement('button');
  closeBtn.textContent = '✕';
  closeBtn.style.cssText = 'background:none;border:none;color:#aaa;cursor:pointer;font-size:14px;';
  closeBtn.onclick = () => panel.remove();
  header.appendChild(titleEl);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 320;
  canvas.style.cssText = 'width:100%; background:#111; border-radius:4px; display:block;';
  panel.appendChild(canvas);

  const infoEl = document.createElement('div');
  infoEl.style.cssText = 'font-size:11px; opacity:0.8; margin-top:8px; line-height:1.6;';
  panel.appendChild(infoEl);

  document.body.appendChild(panel);

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const allPoints = [];
  if (glyph.strokes) glyph.strokes.forEach(s => allPoints.push(...s.points));
  if (glyph.region) allPoints.push(...glyph.region.points);
  if (allPoints.length === 0) { infoEl.textContent = 'No geometry to display.'; return panel; }

  // Glyph normalization guarantees the largest dimension of boundingExtent
  // is exactly 1.0 — scale the drawing to fill most of the canvas
  // regardless of the glyph's own aspect ratio.
  const pad = 24;
  const drawScale = (canvas.width - pad * 2) / 1.1; // small margin beyond the exact unit extent
  const toScreen = (u, v) => ({
    x: canvas.width / 2 + u * drawScale,
    y: canvas.height / 2 - v * drawScale, // flip v: screen y grows downward
  });

  if (glyph.strokes) {
    glyph.strokes.forEach(s => {
      ctx.strokeStyle = s.closed ? 'rgba(80,220,220,0.9)' : 'rgba(255,180,80,0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      s.points.forEach((p, i) => {
        const scr = toScreen(p.u, p.v);
        if (i === 0) ctx.moveTo(scr.x, scr.y); else ctx.lineTo(scr.x, scr.y);
      });
      if (s.closed) ctx.closePath();
      ctx.stroke();

      // Thickness-weighted dots along the path — a quick visual sanity
      // check that per-sample thickness/curvature really did carry
      // through the whole capture pipeline.
      ctx.fillStyle = s.closed ? 'rgba(80,220,220,0.6)' : 'rgba(255,180,80,0.6)';
      s.points.forEach(p => {
        const scr = toScreen(p.u, p.v);
        const r = 1.5 + 2.5 * (p.thickness ?? 1);
        ctx.beginPath(); ctx.arc(scr.x, scr.y, r, 0, Math.PI * 2); ctx.fill();
      });
    });
  }

  if (glyph.region) {
    ctx.fillStyle = 'rgba(200,120,255,0.7)';
    glyph.region.points.forEach(p => {
      const scr = toScreen(p.u, p.v);
      ctx.beginPath(); ctx.arc(scr.x, scr.y, 2, 0, Math.PI * 2); ctx.fill();
    });
  }

  if (symmetryResult && symmetryResult.length > 0) {
    const anyResult = symmetryResult[0];
    const center = anyResult.center ?? { x: 0, y: 0 };
    const centerScr = toScreen(center.x, center.y);
    ctx.fillStyle = 'rgba(255,220,80,0.95)';
    ctx.beginPath(); ctx.arc(centerScr.x, centerScr.y, 4, 0, Math.PI * 2); ctx.fill();

    symmetryResult.filter(r => r.kind === 'reflection').forEach(r => {
      const len = drawScale * 0.65;
      const dx = Math.cos(r.axis.angle) * len, dy = Math.sin(r.axis.angle) * len;
      const p1 = toScreen(r.axis.point.x + dx / drawScale, r.axis.point.y + dy / drawScale);
      const p2 = toScreen(r.axis.point.x - dx / drawScale, r.axis.point.y - dy / drawScale);
      ctx.strokeStyle = 'rgba(255,220,80,0.4)';
      ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
      ctx.setLineDash([]);
    });
  }

  const rotOrders = symmetryResult ? symmetryResult.filter(r => r.kind === 'rotation').map(r => r.order).sort((a,b)=>a-b) : [];
  const reflCount = symmetryResult ? symmetryResult.filter(r => r.kind === 'reflection').length : 0;
  infoEl.innerHTML = `
    Mode: ${glyph.mode}<br>
    Strokes: ${glyph.strokes ? glyph.strokes.length : 'n/a (flood region)'}<br>
    realWorldScale: ${glyph.realWorldScale.toFixed(4)}<br>
    ${symmetryResult !== null ? `Rotational symmetry: ${rotOrders.length ? rotOrders.join(', ') : 'none found'}<br>Reflection axes found: ${reflCount}` : '<i>(no symmetry analysis attached)</i>'}
  `;

  return panel;
}