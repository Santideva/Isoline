// File: src/rendering/WebGLRenderer.js
//
// ── Purpose ──────────────────────────────────────────────────────────────────
// Shared base class for SDFRenderer (2D) and RayMarchRenderer (3D).
// Handles all WebGL boilerplate so subclasses only implement shader sources.
//
// ── Responsibilities ─────────────────────────────────────────────────────────
//   - Create and manage a WebGL <canvas> element
//   - Obtain and configure the WebGL context
//   - Enable standard derivatives extension (for fwidth)
//   - Build, compile, and link shader programs
//   - Create and manage the full-screen quad buffer
//   - Provide typed uniform setter helpers
//   - Handle canvas resize
//   - Annotate shader compiler errors with source context
//   - Expose show/hide/dispose lifecycle methods
//
// ── What subclasses must implement ───────────────────────────────────────────
//   _buildVertexShader()           → string
//   _buildFragmentShader(injected) → string
//
// ── What subclasses may override ─────────────────────────────────────────────
//   render(uniforms, time, ...)    → void   (called every frame)
// ─────────────────────────────────────────────────────────────────────────────

export class WebGLRenderer {
  /**
   * @param {HTMLElement} mountElement  Parent element — canvas is prepended here
   */
  constructor(mountElement) {
    this._mount   = mountElement;
    this._gl      = null;
    this._program = null;
    this._quad    = null;
    this._uloc    = {};        // cached uniform locations
    this._ready   = false;     // true after a successful compile()
    this._hasDerivatives = false;

    this._initCanvas(mountElement);
  }

  // ── Public lifecycle ───────────────────────────────────────────────────────

  /**
   * Compile a new shader program.
   * Subclasses provide _buildVertexShader() and _buildFragmentShader(injected).
   *
   * @param  {string} glslSource  Injected GLSL (node functions from GLSLEvaluator)
   * @returns {{ ok: boolean, error: string|null }}
   */
  compile(glslSource) {
    if (!glslSource || !glslSource.trim()) {
      return { ok: false, error: 'Empty GLSL source.' };
    }

    const gl      = this._gl;
    const vertSrc = this._buildVertexShader();
    const fragSrc = this._buildFragmentShader(glslSource);

    // ── Compile vertex shader ──────────────────────────────────────────────
    const vert = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vert, vertSrc);
    gl.compileShader(vert);
    if (!gl.getShaderParameter(vert, gl.COMPILE_STATUS)) {
      const err = gl.getShaderInfoLog(vert);
      gl.deleteShader(vert);
      return { ok: false, error: `Vertex shader:\n${err}` };
    }

    // ── Compile fragment shader ────────────────────────────────────────────
    const frag = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(frag, fragSrc);
    gl.compileShader(frag);
    if (!gl.getShaderParameter(frag, gl.COMPILE_STATUS)) {
      const err = gl.getShaderInfoLog(frag);
      gl.deleteShader(vert);
      gl.deleteShader(frag);
      return { ok: false, error: `Fragment shader:\n${this._annotateError(fragSrc, err)}` };
    }

    // ── Link ───────────────────────────────────────────────────────────────
    const prog = gl.createProgram();
    gl.attachShader(prog, vert);
    gl.attachShader(prog, frag);
    gl.linkProgram(prog);
    gl.deleteShader(vert);
    gl.deleteShader(frag);

    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const err = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      return { ok: false, error: `Link error:\n${err}` };
    }

    if (this._program) gl.deleteProgram(this._program);
    this._program = prog;
    this._uloc    = {};
    this._ready   = true;

    return { ok: true, error: null };
  }

  /** Show this renderer's canvas */
  show() {
    if (this._canvas) this._canvas.style.display = 'block';
  }

  /** Hide this renderer's canvas */
  hide() {
    if (this._canvas) this._canvas.style.display = 'none';
  }

  /**
   * Resize canvas to new pixel dimensions.
   * @param {number} w  CSS pixel width
   * @param {number} h  CSS pixel height
   */
  resize(w, h) {
    if (!this._canvas) return;
    const dpr = window.devicePixelRatio || 1;
    this._canvas.width  = Math.round(w * dpr);
    this._canvas.height = Math.round(h * dpr);
    this._canvas.style.width  = `${w}px`;
    this._canvas.style.height = `${h}px`;
    if (this._gl) {
      this._gl.viewport(0, 0, this._canvas.width, this._canvas.height);
    }
  }

  /**
   * Set a render scale multiplier. The WebGL canvas renders at
   * (viewport * scale) resolution, then CSS stretches it to fill
   * the full viewport. Lower values = faster rendering, slightly softer.
   * @param {number} scale  0.25–1.0
   */
  setRenderScale(scale) {
    const clamped = Math.max(0.25, Math.min(1.0, scale));
    const prev = this._renderScale ?? 1.0;
    this._renderScale = clamped;

    // Only perform a true WebGL canvas resize when the scale change is
    // large enough to matter (>5%). Small incremental changes from the
    // adaptive system are handled by CSS scaling alone, avoiding the
    // one-blank-frame flash that canvas dimension changes cause.
    const RESIZE_THRESHOLD = 0.05;
    if (Math.abs(clamped - prev) >= RESIZE_THRESHOLD || !this._lastResizeScale) {
      const w = Math.round(window.innerWidth  * clamped);
      const h = Math.round(window.innerHeight * clamped);
      this._canvas.width  = w;
      this._canvas.height = h;
      if (this._gl) {
        this._gl.viewport(0, 0, w, h);
      }
      this._lastResizeScale = clamped;
    }

    // Always update CSS dimensions — handles small incremental changes
    // smoothly without triggering a blank frame.
    this._canvas.style.width  = `${window.innerWidth}px`;
    this._canvas.style.height = `${window.innerHeight}px`;
  }

  /** Release all WebGL resources and remove canvas from DOM */
  dispose() {
    const gl = this._gl;
    if (!gl) return;
    if (this._program) gl.deleteProgram(this._program);
    if (this._quad)    gl.deleteBuffer(this._quad);
    if (this._textures) { this._textures.forEach(rec => { if (rec.tex) gl.deleteTexture(rec.tex); }); this._textures.clear(); }
    if (this._canvas && this._canvas.parentElement) {
      this._canvas.parentElement.removeChild(this._canvas);
    }
    this._ready = false;
  }

  // ── Protected — subclass interface ────────────────────────────────────────

  /** Subclasses must return the vertex shader source string. */
  _buildVertexShader() {
    throw new Error('WebGLRenderer subclass must implement _buildVertexShader()');
  }

  /**
   * Subclasses must return the complete fragment shader source string.
   * @param {string} injected  GLSL node functions from GLSLEvaluator
   */
  _buildFragmentShader(injected) {
    throw new Error('WebGLRenderer subclass must implement _buildFragmentShader()');
  }

  // ── Protected — draw helpers ──────────────────────────────────────────────

  /** Clear the canvas and set viewport. Call at the start of render(). */
  _beginFrame() {
    const gl = this._gl;
    gl.useProgram(this._program);
    gl.viewport(0, 0, this._canvas.width, this._canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Draw the full-screen quad. Call at the end of render(). */
  _drawQuad() {
    const gl     = this._gl;
    this._bindTextures();
    const posLoc = gl.getAttribLocation(this._program, 'aPosition');
    gl.bindBuffer(gl.ARRAY_BUFFER, this._quad);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(posLoc);
  }

  // ── Protected — uniform helpers ───────────────────────────────────────────

  _getUniformLoc(name) {
    if (this._uloc[name] === undefined) {
      this._uloc[name] = this._gl.getUniformLocation(this._program, name);
    }
    return this._uloc[name];
  }

  _u1f(name, v) {
    const loc = this._getUniformLoc(name);
    if (loc !== null) this._gl.uniform1f(loc, v);
  }

  _u2f(name, x, y) {
    const loc = this._getUniformLoc(name);
    if (loc !== null) this._gl.uniform2f(loc, x, y);
  }

  _u3f(name, x, y, z) {
    const loc = this._getUniformLoc(name);
    if (loc !== null) this._gl.uniform3f(loc, x, y, z);
  }

  _u4f(name, x, y, z, w) {
    const loc = this._getUniformLoc(name);
    if (loc !== null) this._gl.uniform4f(loc, x, y, z, w);
  }

  /**
   * Upload a vec3 ARRAY uniform (e.g. uniform vec3 u_5_maskPos[24]) from a
   * flat Float32Array of length count*3. Used by GLSLEvaluator's
   * uniform-array mask encoding (see _maskFieldGLSL) so painted-region
   * sample data updates via a plain buffer upload instead of forcing a
   * full shader recompile on every new stroke.
   */
  _u3fv(name, arr) {
    const loc = this._getUniformLoc(name);
    if (loc !== null) this._gl.uniform3fv(loc, arr);
  }

  /** Upload a float ARRAY uniform from a flat Float32Array. */
  _u1fv(name, arr) {
    const loc = this._getUniformLoc(name);
    if (loc !== null) this._gl.uniform1fv(loc, arr);
  }

  /** Upload a single int uniform (e.g. an active-sample-count). */
  _u1i(name, v) {
    const loc = this._getUniformLoc(name);
    if (loc !== null) this._gl.uniform1i(loc, v);
  }

  // ── Textures (sampler uniforms) ───────────────────────────────────────────
  // A texture travels in the same map as the array uniforms: { size: 'texture', data: Uint8Array (RGBA8), width, height }.
  // It is uploaded only when `data` (by identity) or the size changes, keeps a stable texture unit, and is re-bound on
  // EVERY draw, so a render call with an empty map (resize does this) still draws correctly.
  _applyVecEntry(name, entry) {
    if (entry.size === 'texture') this._ensureTexture(name, entry);
    else if (entry.size === 3) this._u3fv(name, entry.data);
    else this._u1fv(name, entry.data);
  }

  _ensureTexture(name, entry) {
    const gl = this._gl;
    if (!this._textures) this._textures = new Map();
    let rec = this._textures.get(name);
    if (!rec) {
      const used = new Set([...this._textures.values()].map(r => r.unit));
      let unit = 0;
      while (used.has(unit)) unit++;
      rec = { tex: null, unit, data: null, width: 0, height: 0, failed: false };
      this._textures.set(name, rec);
    }
    if (rec.data === entry.data && rec.width === entry.width && rec.height === entry.height) return;
    const maxUnits = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS), maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    rec.data = entry.data; rec.width = entry.width; rec.height = entry.height;   // remembered either way, so a failure is not retried every frame
    if (rec.unit >= maxUnits || entry.width > maxSize || entry.height > maxSize) {
      rec.failed = true;
      console.error(`${this.constructor.name}: cannot use texture "${name}" (${entry.width}x${entry.height}, unit ${rec.unit}); ` +
        `this GPU allows ${maxSize}x${maxSize} textures and ${maxUnits} texture units.`);
      return;
    }
    rec.failed = false;
    if (!rec.tex) rec.tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + rec.unit);
    gl.bindTexture(gl.TEXTURE_2D, rec.tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, entry.width, entry.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, entry.data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

    /**
   * Frees textures the CURRENT program does not use (runs once per program, so a removed mesh's texture is released as
   * soon as the shader without it is compiled and drawn). Asks the GL driver which samplers are active.
   */
  _pruneTextures() {
    if (!this._textures || this._textures.size === 0 || !this._program || this._texturePrunedFor === this._program) return;
    const gl = this._gl, program = this._program, active = new Set();
    const n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(program, i);
      if (info && info.type === gl.SAMPLER_2D) active.add(info.name);
    }
    this._textures.forEach((rec, name) => {
      if (!active.has(name)) { if (rec.tex) gl.deleteTexture(rec.tex); this._textures.delete(name); }
    });
    this._texturePrunedFor = program;
  }

  /** Frees every texture (called when the scene has nothing left to draw). */
  releaseAllTextures() {
    if (!this._textures) return;
    this._textures.forEach((rec) => { if (rec.tex) this._gl.deleteTexture(rec.tex); });
    this._textures.clear();
  }

  _bindTextures() {
    if (!this._textures || this._textures.size === 0) return;
    this._pruneTextures();
    if (this._textures.size === 0) return;
    const gl = this._gl;
    this._textures.forEach((rec, name) => {
      if (rec.failed || !rec.tex) return;
      gl.activeTexture(gl.TEXTURE0 + rec.unit);
      gl.bindTexture(gl.TEXTURE_2D, rec.tex);
      const loc = this._getUniformLoc(name);
      if (loc !== null) gl.uniform1i(loc, rec.unit);
    });
  }

  /** Free one texture explicitly (textures otherwise stay until dispose()). */
  releaseTexture(name) {
    const rec = this._textures && this._textures.get(name);
    if (!rec) return;
    if (rec.tex) this._gl.deleteTexture(rec.tex);
    this._textures.delete(name);
  }

  // ── Private — initialisation ──────────────────────────────────────────────

  _initCanvas(mountElement) {
    this._canvas = document.createElement('canvas');
    this._canvas.style.cssText = `
      position: absolute;
      top: 0; left: 0;
      width: 100%; height: 100%;
      display: none;
      z-index: 0;
    `;

    if (mountElement.firstChild) {
      mountElement.insertBefore(this._canvas, mountElement.firstChild);
    } else {
      mountElement.appendChild(this._canvas);
    }

    const w = mountElement.clientWidth  || window.innerWidth;
    const h = mountElement.clientHeight || window.innerHeight;
    this.resize(w, h);

    this._gl = this._canvas.getContext('webgl', {
      antialias:             false,
      premultipliedAlpha:    false,
      preserveDrawingBuffer: true,   // required for toDataURL() in PNG export
    });

    if (!this._gl) {
      console.error(`${this.constructor.name}: WebGL not available.`);
      return;
    }

    const ext = this._gl.getExtension('OES_standard_derivatives');
    this._hasDerivatives = !!ext;
    if (!ext) {
      console.warn(`${this.constructor.name}: OES_standard_derivatives unavailable.`);
    }

    this._quad = this._createQuad();
  }

  _createQuad() {
    const gl    = this._gl;
    const verts = new Float32Array([-1,-1, 1,-1, -1,1, 1,1]);
    const buf   = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    return buf;
  }

  _annotateError(src, err) {
    const lines  = src.split('\n');
    const result = [err, '\n--- Source context ---'];
    const re     = /ERROR:\s*\d+:(\d+):/g;
    let match;
    const shown = new Set();
    while ((match = re.exec(err)) !== null) {
      const ln = parseInt(match[1], 10) - 1;
      if (!shown.has(ln)) {
        shown.add(ln);
        const s = Math.max(0, ln - 2);
        const e = Math.min(lines.length - 1, ln + 2);
        for (let i = s; i <= e; i++) {
          result.push(`${String(i+1).padStart(4)}: ${lines[i]}${i===ln?' ← ERROR':''}`);
        }
        result.push('');
      }
    }
    return result.join('\n');
  }
}