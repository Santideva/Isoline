// File: src/rendering/SceneManager.js

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { CameraManager } from "./cameraManager.js";
import { LightingManager } from "./LightingManager.js";
import { ComplexShape2D } from "../Geometry/ComplexShape2d.js";
import { TrianglePrimitive, ArcPrimitive } from "../Primitives/primaryDerivativePrimitives.js";
import { CirclePrimitive, RegularPolygonPrimitive, PolytopePrimitive } from "../Primitives/regionPrimitives.js";
import { SpherePrimitive, BoxPrimitive, CylinderPrimitive, CapsulePrimitive, TorusPrimitive, ConePrimitive, InfinitePlanePrimitive } from "../Primitives/solidPrimitives.js";
import { SchurComposition } from "../Primitives/SchurComposition.js";
import { createPolynomialMapping } from "../utils/DistanceMapping.js";
import { stateStore } from "../state/stateStore.js";
import { logger } from "../utils/logger.js";
import * as meshCreator from "../utils/meshCreator.js";
import { NodeEvaluator }  from "../graph/NodeEvaluator.js";
import { GLSLEvaluator }  from "./GLSLEvaluator.js";
import { SDFRenderer }      from "./SDFRenderer.js";
import { RayMarchRenderer } from "./RayMarchRenderer.js";
import { marchingCubes }    from "../utils/marchingCubes.js";
import { trianglesToSTL, downloadSTL } from "../utils/stlExport.js";
import { computeWorldBounds2D, computeWorldBounds3D, applyForwardTransform3D, applyInverseTransform3D } from "../utils/transform3D.js";
import { raymarchToSurface, fibonacciSphereSamples, epsilonForScale, computeLocalFrame, snapToNearestSurface, computeNormal3D, computePrincipalCurvatures3D, computeShapeOperator2x2 } from "../utils/differentialGeometry.js";
import { computeFrameVariation } from "../utils/differentialFrame.js";
import { OrbitGenerators, sphericalToDir } from "./orbitGenerators.js";
import { buildSurfaceGraph, dijkstraGeodesic, curvatureFlood, bakeGeodesicSamples, bakeCurvatureFloodSamples } from "../utils/surfaceGraph.js";
import { decimateSamples, decimateOrderedPath, MAX_MASK_SAMPLES, createEmptyMask, maskHasContent, computeMaskDomeRadius, computeAdaptiveMaskCap, computeTotalArcLength, arcLengthOfPoints } from "../utils/surfaceMask.js";
import { analyzeMeshTopology } from "../utils/topology.js";
import { createMacroContext } from "../hseg/macroContext.js";
import { Macro, gridMaterializer } from "../hseg/Macro.js";
import { setMacroBridge } from "../persistence.js";
import * as surfaceExtraction from "../export/surfaceExtraction.js";
import {
  importSTLAsNode, listImportedAssets, removeImportedAsset, runSelfIntersectionCheck,
  bakeAssetVolume, getImportedAssetVolume, onAssetVolumeEvent, setVolumeLimitsProvider, setVolumeDefaults,
  getImportedAsset, collectUnusedAssets, assetMemoryReport, verifyImportedAsset,
} from "../import/ImportGeometry.js";

export class SceneManager {
  constructor(mountElement) {
    // ── Three.js core ──────────────────────────────────────────────────────
    this.scene       = new THREE.Scene();
    this._mountEl    = mountElement;   // saved so setRenderMode can use it

    this.cameraManager = new CameraManager();
    this.camera   = this.cameraManager.getCamera();

    this.renderer = new THREE.WebGLRenderer({
      antialias:            true,
      preserveDrawingBuffer: true,   // required for toDataURL() in PNG export
    });
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    mountElement.appendChild(this.renderer.domElement);

    // ── Gizmo overlay (Phase 5d) ──────────────────────────────────────────
    // A plain 2D canvas drawn on top of whichever render canvas is active.
    // Replaces the old THREE.js-scene-based pivot gizmo, which only ever
    // rendered in Marching Squares mode (the Three.js scene is hidden via
    // opacity:0 in GLSL/Ray March mode, taking anything living inside it —
    // including the gizmo — invisible along with it). Since this overlay
    // is drawn fresh every frame by projecting world points through the
    // CURRENT camera, using plain 2D canvas draw calls rather than Three.js
    // scene objects, it works identically regardless of render mode.
    this._gizmoOverlay = document.createElement('canvas');
    this._gizmoOverlay.style.cssText = `
      position: absolute; top: 0; left: 0; width: 100%; height: 100%;
      pointer-events: none; z-index: 50;
    `;
    mountElement.appendChild(this._gizmoOverlay);
    this._gizmoNodeId       = null; // node currently showing a pivot gizmo, or null
    this._snapHighlightWorld = null; // {x,y,z} world point of an active snap highlight, or null
    // Sets, not singletons — multiple nodes' embed-anchor rings and/or
    // paint-preview overlays can be shown simultaneously (e.g. comparing
    // two embedNodes' regions side by side). Each used to be a single
    // nullable field, so opening a second node's overlay silently hid
    // the first one's. See showEmbedRegion/hideEmbedRegion and
    // showPaintPreview/hidePaintPreview below for the corrected contract
    // — callers now always pass the SAME nodeId to hide that they passed
    // to show, never a bare "hide whatever's currently showing".
    this._embedRegionNodeIds = new Set(); // embedNode ids currently showing their anchor+region ring
    this._paintPreviewNodeIds = new Set(); // node ids currently showing their painted-region dot overlay
    // Differential-frame debug overlay (Tier 1.1 substrate) — node ids
    // currently showing the frame-variation heatmap built from
    // computeFrameVariation. See showFrameFieldDebug below.
    this._frameFieldDebugNodeIds = new Set();
    this._resizeGizmoOverlay();

    // Attach OrbitControls to the CONTAINER, not to renderer.domElement.
    // This is critical: in ray march mode the ray march canvas sits on top
    // of the Three.js canvas and intercepts all pointer events. By listening
    // on the container, OrbitControls receives events regardless of which
    // canvas is currently on top.
    this.controls = new OrbitControls(this.camera, mountElement);
    this.camera.position.set(0, 0, 5);
    this.controls.update();

    this.lightingManager = new LightingManager(this.scene);

    // ── State ──────────────────────────────────────────────────────────────
    this.activePrimitives = [];
    this.currentSchur     = null;

    // ── Node graph evaluator ───────────────────────────────────────────────
    this.evaluator = new NodeEvaluator(stateStore.nodeGraph);

    // ── Macro (materialization boundary over HSEG) ─────────────────────────
    // ONE context per session. Its factory hands Macro a fresh PRIVATE
    // evaluator each time, with macros ignored, so identity and rebakes are
    // computed from the live graph and never from live caches or old bakes.
    this.macroContext = createMacroContext(stateStore.nodeGraph, () => {
      const ev = new NodeEvaluator(stateStore.nodeGraph);
      ev._ignoreMacros = true;
      return ev;
    });
    this.evaluator.macroContext = this.macroContext;
    // Lets Save/Load check a restored frozen part against THIS graph's live state.
    setMacroBridge({ getContext: (g) => (g === stateStore.nodeGraph ? this.macroContext : null) });

        // ── Import hook ─────────────────────────────────────────────────────────
    // Exposes the BUNDLED import functions to the console. A console `import()` loads a SEPARATE copy of every module,
    // whose asset registry the evaluators cannot see, so anything that must appear in the graph goes through here.
    window._isolineImport = {
      // options: everything importSTLAsNode accepts, plus render (default true: redraw the view) and frame (default true: frame the camera)
      importSTLAsNode: (arrayBuffer, options = {}) => this.importSTL(arrayBuffer, options),
      listAssets: listImportedAssets,
      memory: assetMemoryReport,
      getAsset: getImportedAsset,
      verifyAsset: verifyImportedAsset,
      analyzeField: (options) => surfaceExtraction.analyzeField(stateStore.nodeGraph, this.evaluator, options),
      extraction: surfaceExtraction,
      removeAsset: (id) => { const r = removeImportedAsset(id); this._refreshView(); return r; },
      collectUnused: (options) => { const r = collectUnusedAssets(stateStore.nodeGraph, options); if (r.length) this._refreshView(); return r; },
      checkSelfIntersection: (id, options) => runSelfIntersectionCheck(id, options),
      bakeVolume: (id, options) => bakeAssetVolume(id, options),
      getVolume: (id) => getImportedAssetVolume(id),
      setVolumeDefaults: (o) => setVolumeDefaults(o),
      onVolumeEvent: (cb) => onAssetVolumeEvent(cb),
      refresh: () => this._refreshView(),
    };

    // The GPU limits are read from the Ray March renderer WHEN A BAKE STARTS (it does not exist yet at this point).
    setVolumeLimitsProvider(() => {
      const gl = this.rayMarchRenderer && this.rayMarchRenderer._gl;
      return gl ? { maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE), maxUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) } : null;
    });
    // When a bake ends, the GPU views must redraw. generate() runs on EVERY render, so the shader text is rebuilt (placeholder
    // replaced by the lookup) automatically; the render only has to be requested, because a still camera would never ask for one.
    onAssetVolumeEvent(() => { this._rayMarchDirty = true; this._glslDirty = true; });

    // ── GLSL renderer (Phase 5a) ───────────────────────────────────────────
    this.glslEvaluator    = new GLSLEvaluator(stateStore.nodeGraph);
    this.sdfRenderer      = new SDFRenderer(mountElement);
    this.rayMarchRenderer = new RayMarchRenderer(mountElement);
    // 'marchingSquares' | 'glsl' | 'rayMarch'
    this.renderMode       = 'marchingSquares';

    // ── Animation ─────────────────────────────────────────────────────────
        this._startTime    = performance.now();
        this._animating    = false;
        this._rafHandle    = null;

        // ── Per-frame warning suppression flags ────────────────────────────────
        // These flags limit each warning to one
        // occurrence per "source disappears" event rather than per frame.
        // The flag resets to false as soon as valid source returns, so the
        // warning will fire again if the graph becomes empty a second time.
        this._warnedNoGLSLSource     = false;
        this._warnedNoRayMarchSource = false;

        // ── Ambi-Anamorph orbit camera (V1) ─────────────────────────────────
        this._orbitActive       = false;
        this._orbitGeneratorKey = 'circular';
        this._orbitParams       = { speed: 0.3 };
        this._orbitStartTime    = 0;
        this._curvatureInterestMap = null; // computed on demand, not per-frame
        this._boundingSphereCache = null;
        this._boundingSphereCacheCounter = 0;

        // Stop the orbit the moment the user manually drags — mirrors
        // OrbitControls.autoRotate's free "any drag interrupts" behavior,
        // which we lose by driving camera.position directly instead of
        // through autoRotate (autoRotate can only do fixed-axis circular
        // motion, so it can't express spiral/Lissajous/curvature-guided).
        this.controls.addEventListener('start', () => {
          if (this._orbitActive) this.stopOrbit();
        });

        // ── Resize ────────────────────────────────────────────────────────────
        window.addEventListener("resize", () => this._onResize());
  }


  // ---------------------------------------------------------------------------
  // Public scene-mutation API
  // ---------------------------------------------------------------------------

  /**
   * Add a primitive of the given type to the scene.
   * @param {"line"|"triangle"|"arc"} type
   * @returns {Object} the new primitive entry { instance, type, object }
   */
    addPrimitive(type, uiPos = null, extraParams = {}) {
    let entry = null;
    // Handed to _registerPrimInGraph below (it cannot see this method's arguments).
    this._pendingExtraParams = extraParams || {};
    // Use provided uiPos for card placement, or fall back to origin.
    // NodeCanvas._nextCardPosition() passes the correct left-column
    // position so cards do not appear in the center of the viewport.
    const _uiPos = uiPos || { x: 0, y: 0 };

    switch (type.toLowerCase()) {
      case "line": {
        const lineCount = this.activePrimitives.filter(p => p.type === 'line').length;
        const initialPolyCoeffs = [0, 1, 0.5];
        const polyMapping = createPolynomialMapping(initialPolyCoeffs);
        const shape = new ComplexShape2D({
          metric: { center: { x: 0.5, y: 0.5 }, scale: 1, polyCoeffs: initialPolyCoeffs },
          color: { h: 200, s: 0.8, l: 0.6, a: 1 },
          distanceMapper: polyMapping
        });
        stateStore.addShape(shape);
        entry = { instance: shape, type: "line" };
        entry.object = shape.createLineObject();
        logger.info("Line segment shape instantiated.");
        break;
      }

      case "triangle": {
        const triangleCount = this.activePrimitives.filter(p => p.type === 'triangle').length;
        const triangle = new TrianglePrimitive({
          size: 1,
          rotation: triangleCount * 0.4,
          position: {
            x: -1 + (triangleCount % 3) * 1.2,
            y: Math.floor(triangleCount / 3) * 1.5
          },
          cornerRounding: 0,
          edgeSmoothness: [0, 0, 0],
          color: { h: 210, s: 0.8, l: 0.6, a: 1 },
          blendSmoothness: 8
        });
        triangle.registerWithStateStore(stateStore);
        stateStore.addShape(triangle);
        this._registerPrimInGraph(triangle, 'triangle', {
          size:           triangle.size             ?? 1,
          rotation:       triangle.rotation         ?? 0,
          posX:           triangle.position?.x      ?? 0,
          posY:           triangle.position?.y      ?? 0,
          cornerRounding: triangle.cornerRounding   ?? 0,
        }, _uiPos);
        entry = { instance: triangle, type: "triangle" };
        entry.object = triangle.createObject();
        logger.info("Triangle primitive instantiated.");
        break;
      }

      case "arc": {
        const arcCount = this.activePrimitives.filter(p => p.type === 'arc').length;
        const arc = new ArcPrimitive({
          radius: 1.5,
          startAngle: 0,
          endAngle: Math.PI,
          segments: 8,
          position: {
            x: 1 + (arcCount % 3) * 1.8,
            y: Math.floor(arcCount / 3) * 1.5
          },
          thickness: 0,
          color: { h: 30, s: 0.9, l: 0.5, a: 1 },
          blendSmoothness: 8
        });
        stateStore.addShape(arc);
        this._registerPrimInGraph(arc, 'arc', {
          radius:     arc.radius     ?? 1.5,
          startAngle: arc.startAngle ?? 0,
          endAngle:   arc.endAngle   ?? Math.PI,
          segments:   arc.segments   ?? 8,
          posX:       arc.position?.x ?? 0,
          posY:       arc.position?.y ?? 0,
        }, _uiPos);
        entry = { instance: arc, type: "arc" };
        entry.object = arc.createObject();
        logger.info("Arc primitive instantiated.");
        break;
      }

      case "polytope": {
        const polytopeCount = this.activePrimitives.filter(p => p.type === 'polytope').length;
        const polytope = new PolytopePrimitive({
          vertices: '[[-1,-1],[1,-1],[1,1],[-1,1]]',
          posX: (polytopeCount % 3) * 3,
          posY: Math.floor(polytopeCount / 3) * 3,
          color: { h: 280, s: 0.7, l: 0.55, a: 1 },
        });
        stateStore.addShape(polytope);
        this._registerPrimInGraph(polytope, 'polytope', {
          vertices: polytope.vertices ?? '[[-1,-1],[1,-1],[1,1],[-1,1]]',
          posX:     polytope.posX     ?? 0,
          posY:     polytope.posY     ?? 0,
          rotation: polytope.rotation ?? 0,
        }, _uiPos);
        entry = { instance: polytope, type: 'polytope' };
        entry.object = polytope.createObject();
        logger.info("Polytope primitive instantiated.");
        break;
      }

      case "regularpolygon":
      case "polygon": {
        const polyCount = this.activePrimitives.filter(p => p.type === 'regularPolygon').length;
        const poly = new RegularPolygonPrimitive({
          sides:    6,
          size:     1,
          rotation: 0,
          posX: (polyCount % 3) * 2.5,
          posY: Math.floor(polyCount / 3) * 2.5,
          color: { h: 120, s: 0.7, l: 0.55, a: 1 },
        });
        stateStore.addShape(poly);
        this._registerPrimInGraph(poly, 'regularPolygon', {
          sides:    poly.sides,
          size:     poly.size,
          rotation: poly.rotation ?? 0,
          posX:     poly.posX     ?? 0,
          posY:     poly.posY     ?? 0,
        }, _uiPos);
        entry = { instance: poly, type: 'regularPolygon' };
        entry.object = poly.createObject();
        logger.info(`RegularPolygon primitive instantiated (${poly.sides} sides).`);
        break;
      }

      case "circle": {
        const circleCount = this.activePrimitives.filter(p => p.type === 'circle').length;
        const circle = new CirclePrimitive({
          radius: 1,
          posX: (circleCount % 3) * 2.5,
          posY: Math.floor(circleCount / 3) * 2.5,
          color: { h: 160, s: 0.8, l: 0.5, a: 1 },
        });
        stateStore.addShape(circle);
        this._registerPrimInGraph(circle, 'circle', {
          radius: circle.radius,
          posX:   circle.posX   ?? 0,
          posY:   circle.posY   ?? 0,
        }, _uiPos);
        entry = { instance: circle, type: 'circle' };
        entry.object = circle.createObject();
        logger.info("Circle primitive instantiated.");
        break;
      }

      case "sphere": {
        const count = this.activePrimitives.filter(p => p.type === 'sphere').length;
        const prim  = new SpherePrimitive({
          radius: 1,
          posX: (count % 3) * 2.5, posY: 0, posZ: 0,
          color: { h: 200, s: 0.8, l: 0.5, a: 1 }
        });
        stateStore.addShape(prim);
        this._registerPrimInGraph(prim, 'sphere', {
          radius: prim.radius,
          posX:   prim.posX ?? 0,
          posY:   prim.posY ?? 0,
          posZ:   prim.posZ ?? 0,
        }, _uiPos);
        entry = { instance: prim, type: 'sphere', object: prim.createObject() };
        logger.info('Sphere primitive instantiated.');
        break;
      }

      case "box": {
        const count = this.activePrimitives.filter(p => p.type === 'box').length;
        const prim  = new BoxPrimitive({
          width: 2, height: 2, depth: 2,
          posX: (count % 3) * 3, posY: 0, posZ: 0,
          color: { h: 30, s: 0.8, l: 0.5, a: 1 }
        });
        stateStore.addShape(prim);
        this._registerPrimInGraph(prim, 'box', {
          width:  prim.width,
          height: prim.height,
          depth:  prim.depth,
          posX:   prim.posX ?? 0,
          posY:   prim.posY ?? 0,
          posZ:   prim.posZ ?? 0,
        }, _uiPos);
        entry = { instance: prim, type: 'box', object: prim.createObject() };
        logger.info('Box primitive instantiated.');
        break;
      }

      case "cylinder": {
        const count = this.activePrimitives.filter(p => p.type === 'cylinder').length;
        const prim  = new CylinderPrimitive({
          radius: 1, height: 2, capped: true,
          axis:   'Y',
          posX: (count % 3) * 2.5, posY: 0, posZ: 0,
          color: { h: 120, s: 0.7, l: 0.5, a: 1 }
        });
        stateStore.addShape(prim);
        this._registerPrimInGraph(prim, 'cylinder', {
          radius: prim.radius,
          height: prim.height,
          capped: prim.capped ? 'yes' : 'no',
          axis:   'Y',
          posX:   prim.posX ?? 0,
          posY:   prim.posY ?? 0,
          posZ:   prim.posZ ?? 0,
        }, _uiPos);
        entry = { instance: prim, type: 'cylinder', object: prim.createObject() };
        logger.info('Cylinder primitive instantiated.');
        break;
      }

      case "capsule": {
    const count  = this.activePrimitives.filter(p => p.type === 'capsule').length;
    const height = 2;
    const posX   = (count % 3) * 2.5;
    const posY   = 0;
    const posZ   = 0;
    const radius = 0.5;

    const prim = new CapsulePrimitive({
      radius,
      height,
      posX,
      posY,
      posZ,
    });

    stateStore.addShape(prim);
    this._registerPrimInGraph(prim, 'capsule', { radius, height, posX, posY, posZ }, _uiPos);
    entry = { instance: prim, type: 'capsule', object: prim.createObject() };
    logger.info('Capsule primitive instantiated.');
    break;
  }

      case "torus": {
        const count = this.activePrimitives.filter(p => p.type === 'torus').length;
        const prim  = new TorusPrimitive({
          majorRadius: 2, minorRadius: 0.5,
          posX: (count % 3) * 5, posY: 0, posZ: 0,
          color: { h: 340, s: 0.8, l: 0.5, a: 1 }
        });
        stateStore.addShape(prim);
        this._registerPrimInGraph(prim, 'torus', {
          majorRadius: prim.majorRadius,
          minorRadius: prim.minorRadius,
          posX: prim.posX ?? 0,
          posY: prim.posY ?? 0,
          posZ: prim.posZ ?? 0,
        }, _uiPos);
        entry = { instance: prim, type: 'torus', object: prim.createObject() };
        logger.info('Torus primitive instantiated.');
        break;
      }

      case "cone": {
        const count = this.activePrimitives.filter(p => p.type === 'cone').length;
        const prim  = new ConePrimitive({
          radius: 1,
          height: 2,
          axis:   'Y',
          posX: (count % 3) * 2.5,
          posY: 0,
          posZ: 0,
          color: { h: 20, s: 0.8, l: 0.5, a: 1 }
        });
        stateStore.addShape(prim);
        this._registerPrimInGraph(prim, 'cone', {
          radius: prim.radius,
          height: prim.height,
          axis:   'Y',
          posX:   prim.posX ?? 0,
          posY:   prim.posY ?? 0,
          posZ:   prim.posZ ?? 0,
        }, _uiPos);
        entry = { instance: prim, type: 'cone', object: prim.createObject() };
        logger.info('Cone primitive instantiated.');
        break;
      }

      case "plane": {
        const count = this.activePrimitives.filter(p => p.type === 'plane').length;
        const prim  = new InfinitePlanePrimitive({
          nx: 0,
          ny: 1,
          nz: 0,
          offset: 0,
          color: { h: 210, s: 0.2, l: 0.7, a: 1 }
        });
        stateStore.addShape(prim);
        this._registerPrimInGraph(prim, 'plane', {
          nx:     prim.nx     ?? 0,
          ny:     prim.ny     ?? 1,
          nz:     prim.nz     ?? 0,
          offset: prim.offset ?? 0,
        }, _uiPos);
        entry = { instance: prim, type: 'plane', object: prim.createObject() };
        logger.info('InfinitePlane primitive instantiated.');
        break;
      }

      default:
        logger.warn(`Unknown primitive type "${type}". Defaulting to line.`);
        return this.addPrimitive("line");
    }

    this._applyNodeTransformToMesh(entry.instance.id, entry.object);
    this.activePrimitives.push(entry);
    this._addToScene(entry);
    return entry;
  }

   /**
   * Build a SchurComposition from the given params and render it.
   * @param {Object} schurParams  - { baseIds, operations, weight, rotation, scale, posX, posY }
   * @param {Object} renderParams - { method: "contours (2D)"|"fill (2D)"|"arcs"|"surface (3D)" }
   */
  compose(schurParams, renderParams) {
    // Remove previous composition if any
    if (this.currentSchur) {
      this._removeFromScene(this.currentSchur);
      stateStore.removeShape(this.currentSchur.instance.id);
      this.currentSchur = null;
    }

    // Resolve base shapes
    const bases = schurParams.baseIds
      .map(id => stateStore.getShape(id))
      .filter(s => !!s);

    if (bases.length < 2) {
      logger.warn("compose() requires at least 2 selected shapes.");
      return null;
    }

    // Build the composition
    const schur = new SchurComposition({
      shapes:    bases,
      operations: schurParams.operations,
      weights:   [schurParams.weight],
      rotation:  schurParams.rotation,
      scale:     schurParams.scale,
      position:  { x: schurParams.posX, y: schurParams.posY },
      blendSmoothness: schurParams.weight,
      isoOffset: schurParams.isoOffset !== undefined ? schurParams.isoOffset : 0.15,
      color:     { h: 0, s: 0, l: 0.8, a: 1 },
      onDependencyUpdate: (id, childIds) => stateStore._updateDependencies(id, childIds)
    });

    stateStore.addShape(schur);
    stateStore._updateDependencies(schur.id, schurParams.baseIds);

    // Wire the graph BEFORE rendering so getRootSDF() finds the correct edges.
    this._wireCompositionGraph(schur, bases);
    this.evaluator.invalidate();

    // Render
    const threeObj = this._buildSchurObject(schur, renderParams.method);
    const entry = { instance: schur, type: "schur", object: threeObj };
    this.currentSchur = entry;
    this._addToScene(entry);

    logger.info(`SchurComposition created (id: ${schur.id}), rendered as "${renderParams.method}".`);
    return entry;
  }

  /**
   * Return the activePrimitives array (read-only reference).
   * GUI controllers use this to find the primitive they should edit.
   */
  getActivePrimitives() {
    return this.activePrimitives;
  }

  /**
   * Return the most recently added primitive of a given type, or null.
   * Convenience for GUI slider callbacks.
   */
  getLastOfType(type) {
    const matches = this.activePrimitives.filter(p => p.type === type);
    return matches.length > 0 ? matches[matches.length - 1] : null;
  }

  /**
   * Rebuild the Three.js object for a primitive whose parameters changed.
   * Called from the stateStore.onVisualUpdate callback for triangle and arc types.
   */
  refreshPrimitive(shapeId) {
    const entry = this.activePrimitives.find(p => p.instance.id === shapeId);
    if (!entry) return;
    this._removeFromScene(entry);
    if (typeof entry.instance.createObject === 'function') {
      entry.object = entry.instance.createObject();
    } else if (typeof entry.instance.createLineObject === 'function') {
      entry.object = entry.instance.createLineObject(0);
    }
    this._applyNodeTransformToMesh(shapeId, entry.object);
    this._addToScene(entry);
  }
  /**
   * Refresh all line primitives' geometry (called from the animation loop
   * and from visual-update callbacks).
   * @param {number} time - seconds since start
   */
  updateLineGeometry(time = 0) {
    this.activePrimitives
      .filter(p => p.type === "line")
      .forEach(p => {
        this._removeFromScene(p);
        p.object = p.instance.createLineObject(time);
        this._addToScene(p);
      });
  }

  // ---------------------------------------------------------------------------
  // Visual-pipeline helpers (passed as callbacks to persistence.loadScene)
  // ---------------------------------------------------------------------------

  /** Remove every visual from the Three.js scene and reset active list. */
  clearVisuals() {
    this.scene.children.slice().forEach(obj => this.scene.remove(obj));
    this.activePrimitives.forEach(p => stateStore.removeShape(p.instance.id));
    this.activePrimitives = [];
    if (this.currentSchur) {
      stateStore.removeShape(this.currentSchur.instance.id);
      this.currentSchur = null;
    }
  }

  /** Build and add the visual for a deserialized shape. */
  createVisual(shape) {
    let mesh;
    if (typeof shape.createObject === 'function') {
      mesh = shape.createObject();
    } else if (typeof shape.createLineObject === 'function') {
      mesh = shape.createLineObject(0);
    }
    if (!mesh) {
      logger.warn(`Shape ${shape.id} could not create a visual.`);
      return;
    }
    shape.object = mesh;
    this._addToScene({ object: mesh, instance: shape });
  }

  /** Fire a single render pass (used after scene load). */
  triggerRender() {
    this.renderer.render(this.scene, this.camera);
  }

  /** Expose renderer.domElement for callers that need it. */
  getDOMElement() {
    return this.renderer.domElement;
  }

  // ---------------------------------------------------------------------------
  // Animation loop
  // ---------------------------------------------------------------------------

  start() {
    if (this._animating) return;
    this._animating = true;
    this._loop();
  }

  stop() {
    this._animating = false;
    if (this._rafHandle) cancelAnimationFrame(this._rafHandle);
  }

  _loop() {
    if (!this._animating) return;
    this._rafHandle = requestAnimationFrame(() => this._loop());

    const currentTime = (performance.now() - this._startTime) / 1000.0;

    // Stashed so any click handler (e.g. Freeze) that fires BETWEEN
    // animation frames can read exactly the time value that produced the
    // most recently DRAWN frame, instead of sampling a fresh
    // performance.now() at click-time. Those two can differ by however
    // long the user's click lands after the last frame was drawn — small
    // normally, but the visible "jump" on Freeze came from exactly this
    // gap: the frozen value was computed from a slightly later time than
    // what the user was actually looking at when they clicked.
    this._lastRenderedTime = currentTime;

    // Drive the evaluator's time — only temporal nodes lose their cache.
    this.evaluator.setTime(currentTime);
    this.evaluator.invalidateTemporalNodes();

    // Update time-driven line geometry (existing instance-based path)
    if (
      this.activePrimitives.some(p => p.type === "line") &&
      ["temporal", "sequential", "blended"].includes(stateStore.selectedMappingType)
    ) {
      this.updateLineGeometry(currentTime);
    }

    this._updateOrbit();
    this.controls.update();
    this._drawGizmoOverlay();

    if (this.renderMode === 'glsl') {
      // ── GLSL mode: only re-render when something actually changed ───────
      // Sources of change that require a new render:
      //   1. Camera moved (user dragging / auto-orbit active)
      //   2. Graph or params changed (flagged by _glslDirty, set externally
      //      by _renderGLSL() callers in NodeCanvas and SceneManager)
      //   3. Animated noise nodes (noiseDisplaceNode with animated='yes')
      //      require continuous re-render since uTime changes every frame.
      //
      // _glslDirty is set to true by any code path that changes the graph
      // (param change, node add/remove, edge add/remove). The animation loop
      // here clears it after consuming it.
      const pos = this.camera.position;
      const tgt = this.controls.target;
      const camKey = `${pos.x.toFixed(3)},${pos.y.toFixed(3)},${pos.z.toFixed(3)},${tgt.x.toFixed(3)},${tgt.y.toFixed(3)},${tgt.z.toFixed(3)}`;
      const camMoved = camKey !== this._lastGLSLCamKey;
      if (camMoved) this._lastGLSLCamKey = camKey;

      if (camMoved || this._glslDirty || this._sceneHasAnimatedNodes()) {
        this._glslDirty = false;
        this._renderGLSL();
      }

    } else if (this.renderMode === 'rayMarch') {
      // ── Ray March mode: same logic as GLSL ──────────────────────────────
      // Ray March is the most expensive mode — a full sphere-tracing pass
      // per pixel, 60 times per second on integrated graphics is extremely
      // wasteful when nothing changed. Skip the render entirely when the
      // camera is stationary, no params changed, and no animated nodes exist.
      this.rayMarchRenderer.syncCamera(this.camera, this.controls);

      const pos = this.camera.position;
      const tgt = this.controls.target;
      const camKey = `${pos.x.toFixed(3)},${pos.y.toFixed(3)},${pos.z.toFixed(3)},${tgt.x.toFixed(3)},${tgt.y.toFixed(3)},${tgt.z.toFixed(3)}`;
      const camMoved = camKey !== this._lastRMCamKey;
      if (camMoved) this._lastRMCamKey = camKey;

      if (camMoved || this._rayMarchDirty || this._sceneHasAnimatedNodes()) {
        this._rayMarchDirty = false;
        this._renderRayMarch();
      }

    } else {
      // marchingSquares — Three.js renders the wireframe scene continuously.
      // This is cheap (no shader compilation, no sphere tracing) so
      // unconditional rendering here is acceptable.
      this.renderer.render(this.scene, this.camera);
    }
  }

  /**
   * Returns true if any noiseDisplaceNode in the current graph has
   * animated='yes'. When true, the animation loop must re-render every
   * frame even when the camera is stationary, because uTime changes
   * continuously and the noise pattern evolves with it.
   *
   * Cached for one frame (checked once per loop iteration, not per render
   * call) to avoid re-walking the graph on every animation frame.
   */
  /**
   * Renamed from _sceneHasAnimatedNoise (see call sites below). Generalized
   * to check ANY node's 'animated' param rather than only noiseDisplaceNode
   * — this was the actual root cause of morph/sinusoidal animations
   * appearing to freeze: the render loop only kept re-rendering (absent
   * camera movement) when this check returned true, and it never looked
   * at morphBlend or sinusoidalMapper's own 'animated' flags. A generic
   * check is also future-proof against any node added later that gains
   * its own 'animated' param.
   */
  _sceneHasAnimatedNodes() {
    if (this._animatedNoiseFrame !== undefined &&
        this._animatedNoiseCounter < 30) {
      this._animatedNoiseCounter++;
      return this._animatedNoiseCached;
    }
    this._animatedNoiseCounter = 0;

    const graph = this.glslEvaluator?.graph ?? stateStore.nodeGraph;
    let found = false;
    graph.nodes.forEach(n => {
      if (n.params?.animated === 'yes') found = true;
    });
    this._animatedNoiseCached = found;
    this._animatedNoiseFrame  = true;
    return found;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  _addToScene(entry) {
    if (!entry.object) {
      logger.warn(`Entry has no object to add to scene.`);
      return;
    }
    this.scene.add(entry.object);
    if (entry.instance) entry.instance.rendered = true;
  }

  _removeFromScene(entry) {
    if (!entry.object) return;
    this.scene.remove(entry.object);
    this._disposeObject3D(entry.object);   // every caller discards the old object; three.js re-uploads automatically if one is ever reused
    if (entry.instance) entry.instance.rendered = false;
  }

  /**
   * Apply a node's transform (posX/Y/Z, pivotX/Y/Z, rotateX/Y/Z, scale) to
   * its Three.js preview mesh, so the wireframe proxy shown in the
   * viewport always matches where the SDF actually places the shape.
   *
   * Mirrors the exact same forward composition used by the SDF math
   * (NodeEvaluator._applyNodeTransform / GLSLEvaluator's per-node wrapper):
   *   world = T(pos) · T(pivot) · R·S · T(-pivot) · local
   *
   * Silently does nothing if there's no matching graph node (e.g. this is
   * called on a fully-composed render-result mesh from renderSDF(), which
   * is already fully resolved in world space by the SDF sampling and must
   * NOT be transformed again).
   *
   * @param {number} nodeId
   * @param {THREE.Object3D} object3D
   */
  _applyNodeTransformToMesh(nodeId, object3D) {
    if (!object3D) return;
    const node = stateStore.nodeGraph.nodes.get(nodeId);
    const t = node?.transform;
    if (!t) return;

    object3D.position.set(0, 0, 0);
    object3D.quaternion.identity();
    object3D.scale.set(1, 1, 1);
    object3D.updateMatrix();

    const pivot    = new THREE.Vector3(t.pivotX ?? 0, t.pivotY ?? 0, t.pivotZ ?? 0);
    const euler    = new THREE.Euler(t.rotateX ?? 0, t.rotateY ?? 0, t.rotateZ ?? 0, 'XYZ');
    const quat     = new THREE.Quaternion().setFromEuler(euler);
    const scaleVal = t.scale ?? 1;
    const pos      = new THREE.Vector3(t.posX ?? 0, t.posY ?? 0, t.posZ ?? 0);

    const negPivot = new THREE.Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z);
    const rs       = new THREE.Matrix4().compose(
      new THREE.Vector3(), quat, new THREE.Vector3(scaleVal, scaleVal, scaleVal)
    );
    const toPivot  = new THREE.Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z);
    const toPos    = new THREE.Matrix4().makeTranslation(pos.x, pos.y, pos.z);

    const full = new THREE.Matrix4()
      .multiply(toPos)
      .multiply(toPivot)
      .multiply(rs)
      .multiply(negPivot);

    object3D.applyMatrix4(full);
  }

  /**
   * Show a marker at a node's pivot WORLD position, plus a dashed
   * connector line to the shape's local-origin's CURRENT world position.
   * Together these make the effect of pivot comprehensible even though
   * pivot alone (no rotation/scale) produces no shape movement:
   *   - the marker shows WHERE the fixed point is
   *   - the connector line shows the lever-arm relationship, and visibly
   *     swings/stretches as rotation/scale sliders move, making the
   *     "rotate around this point" effect legible as you drag.
   *
   * Pivot marker world position: position + pivot (see transform3D.js
   * header derivation — this is the one local point the transform holds
   * fixed under rotation/scale).
   * Connector endpoint: applyForwardTransform3D({x:0,y:0,z:0}, t) — the
   * shape's own local origin mapped forward into world space, which DOES
   * move under rotation/scale, unlike the pivot point itself.
   */
  showPivotGizmo(nodeId) {
    this._gizmoNodeId = nodeId;
    this._drawGizmoOverlay();
  }

  hidePivotGizmo() {
    this._gizmoNodeId = null;
    this._drawGizmoOverlay();
  }

  /**
   * Draw the pivot gizmo (marker + dashed connector) and any active snap
   * highlight onto the 2D overlay canvas, by projecting their world-space
   * points through the CURRENT camera. Called every animation frame
   * (cheap — plain 2D canvas draws, no shader/scene involvement) so it
   * stays correct as the camera orbits, regardless of which render mode
   * (marchingSquares / glsl / rayMarch) is currently active.
   */
  _drawGizmoOverlay() {
    const canvas = this._gizmoOverlay;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Same staleness concern as pickNodeAtScreenPosition/findNearestSnapPoint —
    // ensure matrices are current before projecting.
    this.camera.updateMatrixWorld(true);

    const project = (worldPt) => {
      const v = new THREE.Vector3(worldPt.x, worldPt.y, worldPt.z).project(this.camera);
      if (v.z > 1 || v.z < -1) return null; // behind camera
      return { x: (v.x * 0.5 + 0.5) * canvas.width, y: (-v.y * 0.5 + 0.5) * canvas.height };
    };

    if (this._gizmoNodeId !== null) {
      const node = stateStore.nodeGraph.nodes.get(this._gizmoNodeId);
      const t = node?.transform;
      if (t) {
        const pivotWorld  = { x: (t.posX??0)+(t.pivotX??0), y: (t.posY??0)+(t.pivotY??0), z: (t.posZ??0)+(t.pivotZ??0) };
        const originWorld = applyForwardTransform3D({ x: 0, y: 0, z: 0 }, t);
        const pScreen = project(pivotWorld);
        const oScreen = project(originWorld);

        if (pScreen && oScreen) {
          ctx.setLineDash([6, 4]);
          ctx.strokeStyle = 'rgba(127,119,221,0.85)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(pScreen.x, pScreen.y);
          ctx.lineTo(oScreen.x, oScreen.y);
          ctx.stroke();
        }
        if (pScreen) {
          ctx.setLineDash([]);
          ctx.fillStyle = 'rgba(127,119,221,0.95)';
          ctx.beginPath();
          ctx.arc(pScreen.x, pScreen.y, 6, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    if (this._snapHighlightWorld) {
      const s = project(this._snapHighlightWorld);
      if (s) {
        ctx.fillStyle = 'rgba(255,204,51,0.95)';
        ctx.beginPath();
        ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    this._embedRegionNodeIds.forEach(nodeId => {
      this._drawEmbedRegionOverlay(nodeId, ctx, project);
    });

    this._paintPreviewNodeIds.forEach(nodeId => {
      this._drawPaintPreviewOverlay(nodeId, ctx, project);
    });

    this._frameFieldDebugNodeIds.forEach(nodeId => {
      this._drawFrameFieldOverlay(nodeId, ctx, project);
    });
  }

  /**
   * Live visual feedback for the universal Surface Region paint tool —
   * projects each of a node's baked mask.samples to screen space and
   * draws a small dot, so the user can see what's selected regardless of
   * whether anything currently consumes the mask (a masked mapper, or an
   * embedNode using paintedRegion). Deliberately simple — reuses the same
   * world→screen projection helper _drawGizmoOverlay already builds for
   * the pivot gizmo and embed-region ring, adding no new rendering path.
   */
  _drawPaintPreviewOverlay(nodeId, ctx, project) {
    const node = stateStore.nodeGraph.nodes.get(nodeId);
    const samples = node?.mask?.samples;
    if (!Array.isArray(samples) || samples.length === 0) return;

    const t = node.transform;
    const breaks = new Set(node.mask.strokeBreaks || []);
    const worldPoints = samples.map(s => {
      const w = applyForwardTransform3D(s, t);
      return { world: w, screen: project(w), sample: s };
    });

    // Connecting lines trace the STROKE PATH — drawn for both
    // 'euclidean' (live drag) and 'geodesic' (committed paint), since
    // both now represent an ordered path (see surfaceMask.js's
    // evaluateMaskAt). 'curvatureFlood' samples are an unordered area,
    // so no lines are drawn for that mode. A line is skipped wherever
    // strokeBreaks marks the start of a new stroke.
    if (node.mask.mode !== 'curvatureFlood' && worldPoints.length >= 2) {
      ctx.strokeStyle = 'rgba(80,220,220,0.5)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      let started = false;
      worldPoints.forEach(({ screen }, i) => {
        if (!screen) { started = false; return; }
        if (breaks.has(i)) started = false;
        if (!started) { ctx.moveTo(screen.x, screen.y); started = true; }
        else ctx.lineTo(screen.x, screen.y);
      });
      ctx.stroke();
    }

    ctx.fillStyle = 'rgba(80,220,220,0.75)';
    worldPoints.forEach(({ screen, sample }) => {
      if (!screen) return;
      const r = 2.5 + 3 * (sample.w ?? 1);
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, r, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  /**
   * Show/hide the paint-region dot overlay for a given node. Multiple
   * nodes can have this shown at once — showing node B's overlay no
   * longer hides node A's. Callers must hide by the SAME nodeId they
   * showed; see _armPaintBrush/_armPaintFlood in NodeCanvas.js for the
   * toggle logic and the cross-arming fix this enables.
   */
  showPaintPreview(nodeId) {
    this._paintPreviewNodeIds.add(nodeId);
    this._drawGizmoOverlay();
  }

  hidePaintPreview(nodeId) {
    this._paintPreviewNodeIds.delete(nodeId);
    this._drawGizmoOverlay();
  }

  /** True if this node currently has its paint-preview overlay shown. */
  isPaintPreviewVisible(nodeId) {
    return this._paintPreviewNodeIds.has(nodeId);
  }

  /**
   * Show/hide an embedNode's anchor+region ring. Multiple embedNodes can
   * have this shown at once — see showPaintPreview's identical comment
   * above. Callers hide by the SAME nodeId they showed; NodeCanvas no
   * longer needs its own "which node's ring is showing" bookkeeping
   * (formerly _embedRegionVisibleFor) to avoid hiding a DIFFERENT node's
   * ring — deleting an id that isn't in the set is already a safe no-op.
   */
  showEmbedRegion(nodeId) {
    this._embedRegionNodeIds.add(nodeId);
    this._drawGizmoOverlay();
  }

  hideEmbedRegion(nodeId) {
    this._embedRegionNodeIds.delete(nodeId);
    // The anchor/frame/curvature computation cached per node id in
    // _drawEmbedRegionOverlay (see its fingerprint-keyed cache) is
    // pointless to keep once the ring is hidden.
    this._embedRegionCache?.delete(nodeId);
    this._drawGizmoOverlay();
  }

  /** True if this embedNode currently has its region ring shown. */
  isEmbedRegionVisible(nodeId) {
    return this._embedRegionNodeIds.has(nodeId);
  }

  /**
   * Show/hide the differential-frame debug overlay for a node — samples
   * computeFrameVariation (src/utils/differentialFrame.js) at a spread of
   * points across the node's own surface and draws a small heatmap dot at
   * each: near-zero (blue) where the local tangent frame barely changes as
   * you move across the surface there, ramping through green to red where
   * it changes quickly (tight curves, seams). This is the visual check for
   * whether transportFrame/computeFrameVariation are correct — a flat
   * plane should read as uniformly blue, a sphere as uniformly one
   * mid-tone, a cylinder as varying around its curved direction but not
   * along its straight axis.
   *
   * Developer/debug substrate (Tier 1.1) — not yet wired to a card button.
   * Toggle from the console: sceneManager.showFrameFieldDebug(nodeId).
   * Multiple nodes can have this shown at once, same convention as
   * showEmbedRegion/showPaintPreview above.
   */
  showFrameFieldDebug(nodeId) {
    this._frameFieldDebugNodeIds.add(nodeId);
    this._drawGizmoOverlay();
  }

  hideFrameFieldDebug(nodeId) {
    this._frameFieldDebugNodeIds.delete(nodeId);
    this._frameFieldCache?.delete(nodeId);
    this._drawGizmoOverlay();
  }

  /** True if this node currently has the frame-field debug overlay shown. */
  isFrameFieldDebugVisible(nodeId) {
    return this._frameFieldDebugNodeIds.has(nodeId);
  }

  /**
   * Draw a translucent ring at an embedNode's (self-corrected) anchor,
   * sized to regionSize, oriented in the host's local tangent plane at
   * that point — the actual visual answer to "what area is selected".
   * Recomputed fresh every call (every animation frame while shown) so it
   * live-updates as anchor/regionSize sliders move or the host is edited.
   *
   * Deliberately reuses whatever's already cached in this.evaluator
   * rather than calling invalidate() — this is a UI aid, not a render
   * path, and forcing a full cache invalidation every frame here would
   * needlessly cost every OTHER render path that shares the same evaluator.
   */
  _drawEmbedRegionOverlay(nodeId, ctx, project) {
    const node = stateStore.nodeGraph.nodes.get(nodeId);
    if (!node || node.type !== 'embedNode') return;
    const hostEdge = stateStore.nodeGraph.getIncomingEdge(node.id, 'hostSdf');
    if (!hostEdge) return;
    const hostNode = stateStore.nodeGraph.nodes.get(hostEdge.fromNode);

    const p = node.params;
    const hostHasMask = maskHasContent(hostNode?.mask);

    // Cache the expensive part (anchor snap + local frame + principal
    // curvature), keyed by a fingerprint of everything that could
    // change it. Recomputing this EVERY frame — the previous behavior —
    // cost a ~19-SDF-eval curvature computation every single frame
    // purely from this ring being visible, independent of any actual
    // animated node. Only the cheap projection/drawing below still runs
    // every frame; the expensive part now only recomputes when
    // something relevant actually changed.
    const fingerprint = JSON.stringify({
      hostId: hostEdge.fromNode,
      anchor: { x: p.anchorX, y: p.anchorY, z: p.anchorZ },
      regionSize: p.regionSize, depth: p.depth,
      hostParams: hostNode?.params, hostTransform: hostNode?.transform,
      maskSampleCount: hostNode?.mask?.samples?.length ?? 0,
      maskFalloff: hostNode?.mask?.falloffRadius, maskMode: hostNode?.mask?.mode,
    });

    if (!this._embedRegionCache) this._embedRegionCache = new Map();
    let cached = this._embedRegionCache.get(node.id);

    if (!cached || cached.fingerprint !== fingerprint) {
      this.evaluator.graph = stateStore.nodeGraph;
      let hostResult;
      try { hostResult = this.evaluator.evaluate(hostEdge.fromNode); } catch (e) { return; }
      const hostFn = hostResult?.sdf || hostResult?.result;
      if (typeof hostFn !== 'function') return;

      let anchor, radius;
      if (hostHasMask) {
        // Mirrors NodeEvaluator/GLSLEvaluator's own confinement-radius
        // math exactly, so this ring can never visually disagree with
        // the radius actually used to render the embed.
        const samples = hostNode.mask.samples;
        let mcx = 0, mcy = 0, mcz = 0;
        samples.forEach(s => { mcx += s.x; mcy += s.y; mcz += s.z; });
        const sN = samples.length || 1;
        mcx /= sN; mcy /= sN; mcz /= sN;
        let maxDist = 0;
        samples.forEach(s => {
          const d = Math.hypot(s.x - mcx, s.y - mcy, s.z - mcz);
          if (d > maxDist) maxDist = d;
        });
        const domePad = computeMaskDomeRadius(samples, hostNode.mask.falloffRadius);
        const hostScale = Math.abs(hostNode.transform?.scale ?? 1);
        const footprintRadius = (maxDist + domePad) * (hostScale > 1e-6 ? hostScale : 1);
        const userScale = hostNode.mask.mode === 'curvatureFlood'
          ? Math.max(p.regionSize ?? 1.0, 0.05) : 1;
        radius = Math.max(footprintRadius * userScale, 1e-4);

        const centroidLocal = { x: mcx, y: mcy, z: mcz };
        const centroidWorld = applyForwardTransform3D(centroidLocal, hostNode.transform || {});
        anchor = snapToNearestSurface(hostFn, centroidWorld, 4);
      } else {
        const rawAnchor = { x: p.anchorX ?? 0, y: p.anchorY ?? 0, z: p.anchorZ ?? 0 };
        anchor = snapToNearestSurface(hostFn, rawAnchor, 4);
        radius = p.regionSize ?? 1.0;
      }

      const frame = computeLocalFrame(hostFn, anchor);
      const curv  = frame ? computePrincipalCurvatures3D(hostFn, anchor) : null;

      cached = { fingerprint, anchor, radius, frame, curv };
      this._embedRegionCache.set(node.id, cached);
    }

    const { anchor, radius, frame, curv } = cached;
    if (!frame) return; // degenerate gradient at this anchor — nothing stable to draw

    const n = frame.normal;
    const tx = frame.tangent.x,   ty = frame.tangent.y,   tz = frame.tangent.z;
    const bx = frame.bitangent.x, by = frame.bitangent.y, bz = frame.bitangent.z;

    const RING_SEGMENTS = 24;
    const screenPts = [];
    for (let i = 0; i <= RING_SEGMENTS; i++) {
      const a = (i / RING_SEGMENTS) * Math.PI * 2;
      const wx = anchor.x + radius * (Math.cos(a)*tx + Math.sin(a)*bx);
      const wy = anchor.y + radius * (Math.cos(a)*ty + Math.sin(a)*by);
      const wz = anchor.z + radius * (Math.cos(a)*tz + Math.sin(a)*bz);
      screenPts.push(project({ x: wx, y: wy, z: wz }));
    }

    if (screenPts.every(pt => pt === null)) return;

    ctx.beginPath();
    let started = false;
    screenPts.forEach(pt => {
      if (!pt) return;
      if (!started) { ctx.moveTo(pt.x, pt.y); started = true; }
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.strokeStyle = 'rgba(80,220,220,0.9)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = 'rgba(80,220,220,0.12)';
    ctx.fill();

    const anchorScreen = project(anchor);
    if (anchorScreen) {
      ctx.fillStyle = 'rgba(80,220,220,0.95)';
      ctx.beginPath();
      ctx.arc(anchorScreen.x, anchorScreen.y, 5, 0, Math.PI * 2);
      ctx.fill();
    }

    if (anchorScreen) {
      const axisLen = Math.max(radius * 0.6, 0.15);
      const drawAxis = (dx, dy, dz, color, label) => {
        const tip = project({
          x: anchor.x + dx * axisLen,
          y: anchor.y + dy * axisLen,
          z: anchor.z + dz * axisLen,
        });
        if (!tip) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(anchorScreen.x, anchorScreen.y);
        ctx.lineTo(tip.x, tip.y);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = '11px sans-serif';
        ctx.fillText(label, tip.x + 3, tip.y - 3);
      };
      drawAxis(tx, ty, tz,     'rgba(255,90,90,0.95)',   'X');
      drawAxis(bx, by, bz,     'rgba(90,255,120,0.95)',  'Y');
      drawAxis(n.x, n.y, n.z,  'rgba(90,150,255,0.95)',  'Z (normal)');

      if (curv) {
        const maxK = Math.max(Math.abs(curv.k1), Math.abs(curv.k2), 1e-6);
        const drawPrincipal = (dir, k, color, label) => {
          const len = axisLen * 0.9 * (Math.abs(k) / maxK);
          if (len < 1e-4) return;
          const tip1 = project({ x: anchor.x + dir.x*len, y: anchor.y + dir.y*len, z: anchor.z + dir.z*len });
          const tip2 = project({ x: anchor.x - dir.x*len, y: anchor.y - dir.y*len, z: anchor.z - dir.z*len });
          if (!tip1 || !tip2) return;
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(tip1.x, tip1.y);
          ctx.lineTo(tip2.x, tip2.y);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = color;
          ctx.font = '10px sans-serif';
          ctx.fillText(`${label} ${k.toFixed(2)}`, tip1.x + 3, tip1.y + 10);
        };
        drawPrincipal(curv.dir1, curv.k1, 'rgba(255,200,60,0.9)', 'k1');
        drawPrincipal(curv.dir2, curv.k2, 'rgba(230,120,255,0.9)', 'k2');
      }

      const depthVal = p.depth ?? 0.35;
      [1, -1].forEach(sign => {
        const tip = project({
          x: anchor.x + n.x * depthVal * sign,
          y: anchor.y + n.y * depthVal * sign,
          z: anchor.z + n.z * depthVal * sign,
        });
        if (!tip) return;
        ctx.strokeStyle = 'rgba(255,220,80,0.9)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(tip.x, tip.y, 4, 0, Math.PI * 2);
        ctx.stroke();
      });
    }
  }

  /**
   * Sample the node's own (isolated) surface at a spread of points and
   * compute computeFrameVariation at each — the raw data behind
   * _drawFrameFieldOverlay below. Mirrors computeCurvatureInterestMap's
   * existing sampling pattern (Fibonacci-sphere directions, ray-marched
   * inward to the true surface) exactly, so this is a proven approach in
   * this codebase, not a new sampling strategy.
   */
  _computeFrameFieldSamples(nodeId, sampleCount = 24) {
    const fn = this._isolatedSDF(nodeId);
    if (!fn) return [];

    const node = stateStore.nodeGraph.nodes.get(nodeId);
    const radius = this.estimateNodeRadius(nodeId);
    const center = {
      x: node?.transform?.posX ?? 0,
      y: node?.transform?.posY ?? 0,
      z: node?.transform?.posZ ?? 0,
    };
    const eps = epsilonForScale(radius);
    const directions = fibonacciSphereSamples(sampleCount);

    const samples = [];
    let maxMagnitude = 0;

    directions.forEach(dir => {
      const origin = {
        x: center.x - dir.x * radius * 1.8,
        y: center.y - dir.y * radius * 1.8,
        z: center.z - dir.z * radius * 1.8,
      };
      const hit = raymarchToSurface(fn, origin, dir, radius * 4, eps);
      if (!hit) return;

      const frame = computeLocalFrame(fn, hit, eps);
      if (!frame) return;

      const variation = computeFrameVariation(fn, hit, frame, eps);
      if (!variation) return;

      // Combined "how fast is the frame turning here", both tangent
      // directions together — the single number the heatmap color maps.
      const combinedMagnitude = Math.sqrt(
        variation.alongTangent.magnitude   * variation.alongTangent.magnitude +
        variation.alongBitangent.magnitude * variation.alongBitangent.magnitude
      );
      if (combinedMagnitude > maxMagnitude) maxMagnitude = combinedMagnitude;

      samples.push({ frame, combinedMagnitude });
    });

    // Normalize against THIS node's own max so the heatmap always uses the
    // full blue→red range regardless of the shape's absolute scale —
    // same normalization pattern computeCurvatureInterestMap already uses.
    const norm = maxMagnitude > 1e-9 ? maxMagnitude : 1;
    samples.forEach(s => { s.normalizedMagnitude = s.combinedMagnitude / norm; });
    return samples;
  }

  /**
   * Draw the frame-variation heatmap dots for one node. Recomputed only
   * when the node's own params/transform actually change (fingerprint
   * cache, same pattern as _drawEmbedRegionOverlay) — this involves real
   * SDF sampling work and should not re-run on every animation frame just
   * because the overlay happens to be visible.
   */
  _drawFrameFieldOverlay(nodeId, ctx, project) {
    const node = stateStore.nodeGraph.nodes.get(nodeId);
    if (!node) return;

    if (!this._frameFieldCache) this._frameFieldCache = new Map();
    const fingerprint = JSON.stringify({ params: node.params, transform: node.transform });
    let cached = this._frameFieldCache.get(nodeId);
    if (!cached || cached.fingerprint !== fingerprint) {
      cached = { fingerprint, samples: this._computeFrameFieldSamples(nodeId, 24) };
      this._frameFieldCache.set(nodeId, cached);
    }

    const t = node.transform;
    cached.samples.forEach(({ frame, normalizedMagnitude }) => {
      const worldPoint = applyForwardTransform3D(frame.point, t);
      const screen = project(worldPoint);
      if (!screen) return;

      // Blue (low variation) → green (mid) → red (high variation).
      const m = Math.max(0, Math.min(1, normalizedMagnitude));
      const r = Math.round(255 * m);
      const b = Math.round(255 * (1 - m));
      const g = Math.round(255 * (1 - Math.abs(m - 0.5) * 2));
      ctx.fillStyle = `rgba(${r},${g},${b},0.85)`;
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, 4, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  showSnapHighlight(worldPos) {
    this._snapHighlightWorld = { x: worldPos.x, y: worldPos.y, z: worldPos.z };
    this._drawGizmoOverlay();
  }

  hideSnapHighlight() {
    this._snapHighlightWorld = null;
    this._drawGizmoOverlay();
  }

  /** Local-space landmark points for a node, with a safe fallback (origin
   *  only) for node types that don't define getLocalSnapPoints() —
   *  primarily blend/transform nodes, which have no explicit shape of
   *  their own but still have a meaningful transform anchor to snap to. */
  _getNodeLocalSnapPoints(nodeId) {
    const shape = stateStore.getShape(nodeId);
    if (shape && typeof shape.getLocalSnapPoints === 'function') {
      return shape.getLocalSnapPoints();
    }
    return [{ x: 0, y: 0, z: 0 }];
  }

  /**
   * Build the world-space snap candidate pool for a drag operation.
   * @param {'position'|'pivot'} mode
   * @param {number} draggedNodeId
   */
  _collectSnapCandidates(mode, draggedNodeId) {
    const graph = stateStore.nodeGraph;
    const candidates = [];

    graph.nodes.forEach((node, id) => {
      if (node.type === 'outputNode') return;
      const isSelf = id === draggedNodeId;
      // Position snap excludes the dragged node's own points — snapping a
      // shape's position to its own corner is meaningless, since the
      // shape moves together with its own position.
      if (mode === 'position' && isSelf) return;

      const localPts = this._getNodeLocalSnapPoints(id);
      localPts.forEach(lp => {
        const w = applyForwardTransform3D(lp, node.transform || {});
        candidates.push({
          world: new THREE.Vector3(w.x, w.y, w.z),
          local: isSelf ? lp : null,
          sourceNodeId: id,
          isSelf,
        });
      });
    });

    return candidates;
  }

  /**
   * Find the screen-nearest snap candidate to a cursor position, within a
   * pixel threshold. Returns null if nothing qualifies.
   */
  findNearestSnapPoint(clientX, clientY, mode, draggedNodeId, thresholdPx = 24) {
    // Same staleness issue as pickNodeAtScreenPosition — see its comment.
    this.camera.updateMatrixWorld(true);

    const candidates = this._collectSnapCandidates(mode, draggedNodeId);
    if (candidates.length === 0) return null;

    const rect = this.renderer.domElement.getBoundingClientRect();
    let best = null;
    let bestDist = thresholdPx;

    candidates.forEach(c => {
      const ndc = c.world.clone().project(this.camera);
      if (ndc.z > 1 || ndc.z < -1) return; // behind camera / clipped
      const sx = (ndc.x * 0.5 + 0.5) * rect.width  + rect.left;
      const sy = (-ndc.y * 0.5 + 0.5) * rect.height + rect.top;
      const dist = Math.hypot(sx - clientX, sy - clientY);
      if (dist < bestDist) { bestDist = dist; best = c; }
    });

    return best;
  }

  /**
   * Click-to-select picking: given a screen-space click position, find
   * which node's geometry is actually visible at that pixel.
   *
   * Approach (CPU-side, works identically across all three render modes
   * since it never touches the GPU):
   *   1. Build a world-space ray from the camera through the clicked pixel.
   *   2. Sphere-trace that ray against the fully combined scene SDF
   *      (evaluator.getRootSDF()) to find the world-space hit point —
   *      exactly what's visibly rendered at that pixel, regardless of
   *      which render mode is currently displaying it.
   *   3. Evaluate every top-level node's OWN (already transform-wrapped)
   *      SDF at that hit point, and pick whichever node reports the value
   *      closest to zero — i.e. whichever node's surface actually passes
   *      through that point.
   *
   * IMPORTANT — which node this selects: for a linear chain
   * (primitive → transform → transform → output), only the LAST node
   * before output has a value near zero at the point actually visible in
   * the viewport — every upstream node's own SDF describes an earlier,
   * different intermediate shape. So this method selects the TAIL node of
   * whatever chain produced the visible surface, not necessarily the
   * originating primitive — this mirrors how viewport picking already
   * works in Houdini (clicking selects what's on display, not an
   * arbitrary upstream generator) and is intentional, not a limitation.
   *
   * Works for both 2D and 3D geometry: 2D primitives' SDFs ignore the Z
   * coordinate entirely, so sphere-tracing still converges correctly on
   * (x,y) regardless of which Z the ray happens to be at when it converges.
   *
   * @param {number} clientX  Mouse event clientX
   * @param {number} clientY  Mouse event clientY
   * @returns {number|null}   The picked node's id, or null if nothing was hit
   */
   pickNodeAtScreenPosition(clientX, clientY) {
    // Camera.matrixWorld/matrixWorldInverse only get recomputed during
    // renderer.render(scene, camera)'s traversal, which only happens in
    // marchingSquares mode (see _loop()) — in GLSL/Ray March mode that
    // call is skipped, so these matrices go stale the moment OrbitControls
    // moves the camera. Raycasting/projecting with stale matrices produces
    // wrong results except by coincidence (e.g. dead-center clicks lining
    // up with whatever the camera's last-rendered orientation happened to
    // be). Force a refresh here so picking works correctly in all modes.
    this.camera.updateMatrixWorld(true);

    const dom  = this.renderer.domElement;
    const rect = dom.getBoundingClientRect();
    const ndcX =  ((clientX - rect.left) / rect.width)  * 2 - 1;
    const ndcY = -((clientY - rect.top)  / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera({ x: ndcX, y: ndcY }, this.camera);
    const ro = raycaster.ray.origin;
    const rd = raycaster.ray.direction;

    this.evaluator.graph = stateStore.nodeGraph;
    this.evaluator.invalidate();
    const sdf = this.evaluator.getRootSDF();
    if (!sdf) return null;

    // ── Step 1: sphere-trace to find the world-space hit point ───────────
    const MAX_STEPS = 256;
    const MAX_DIST  = 100;
    const EPS       = 0.001;
    let t = 0.01;
    let hitPoint = null;

    for (let i = 0; i < MAX_STEPS; i++) {
      const p = { x: ro.x + rd.x * t, y: ro.y + rd.y * t, z: ro.z + rd.z * t };
      let d;
      try { d = sdf(p); } catch (e) { break; }
      if (!isFinite(d)) break;
      if (d < EPS) { hitPoint = p; break; }
      t += d;
      if (t > MAX_DIST) break;
    }

    if (!hitPoint) return null; // clicked empty space

    // ── Step 2: find which top-level node's own SDF is closest to zero ───
    const graph = stateStore.nodeGraph;
    let bestId  = null;
    let bestAbs = Infinity;

    graph.nodes.forEach((node, id) => {
      if (node.type === 'outputNode') return;
      let result;
      try {
        result = this.evaluator.evaluate(id);
      } catch (e) {
        return; // node evaluation failed (e.g. missing required input) — skip
      }
      const fn = result?.sdf || result?.result;
      if (typeof fn !== 'function') return; // mapper/time/oscillator nodes — not pickable

      let v;
      try { v = fn(hitPoint); } catch (e) { return; }
      const av = Math.abs(v);
      if (av < bestAbs) { bestAbs = av; bestId = id; }
    });

    return bestId;
  }

  /**
   * Estimate a node's own approximate "radius" (half-extent) by sphere-
   * tracing outward from its own transform position along ten directions,
   * using ONLY that node's own (already transform-wrapped) SDF — never
   * the combined scene. Used by Morph Auto-Fit to compare two shapes'
   * sizes before proposing a compensating scale.
   *
   * Coarse by design: good enough to roughly equalize two shapes'
   * apparent size, not a precise bounding-volume computation.
   */
  estimateNodeRadius(nodeId) {
    // Array-aware dispatch: a Repeat or finite-extent Tiling node's
    // nearest-surface sphere-trace only ever finds the EDGE OF ONE COPY,
    // not the array's true outer extent — the acknowledged limitation
    // from Auto-Fit's first version. For these two types, compute the
    // extent analytically from the array's own params instead.
    const arrayNode = stateStore.nodeGraph.nodes.get(nodeId);
    if (arrayNode && arrayNode.type === 'importedGeometry') {
      const s = this._importedWorldSphere(arrayNode);
      if (s) return s.r;   // exact, from the mesh's own bounds
    }
    const isArrayNode = arrayNode && (
      arrayNode.type === 'repeatNode' ||
      (arrayNode.type === 'tilingNode' && arrayNode.params?.extent === 'finite')
    );
    if (isArrayNode) return this._estimateArrayRadius(nodeId, arrayNode);

    this.evaluator.graph = stateStore.nodeGraph;
    this.evaluator.invalidate();
    let result;
    try { result = this.evaluator.evaluate(nodeId); } catch (e) { return 1; }
    const fn = result?.sdf || result?.result;
    if (typeof fn !== 'function') return 1;

    const node = stateStore.nodeGraph.nodes.get(nodeId);
    const nominalCenter = {
      x: node?.transform?.posX ?? 0,
      y: node?.transform?.posY ?? 0,
      z: node?.transform?.posZ ?? 0,
    };

    // Some primitives are NOT centered on their own local origin — Cone's
    // apex sits exactly at (0,0,0) (see GLSLEvaluator._generate3DNode's
    // cone case: q.y ranges 0..height, not -height/2..height/2). Tracing
    // OUTWARD from a point already ON the surface finds a sign change on
    // the very first step, reporting a near-zero radius. Detect that case
    // and find a genuinely-interior point to sample from instead.
    const center = this._robustShapeCenter(fn, nominalCenter);

    const DIRS = [
      [1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],
      [0.577,0.577,0.577],[-0.577,0.577,0.577],
      [0.577,-0.577,0.577],[0.577,0.577,-0.577],
    ];
    const MAX_DIST = 20, STEP = 0.05;
    const radii = [];

    DIRS.forEach(([dx, dy, dz]) => {
      let t = 0, lastSign = null, lastCrossing = null;
      while (t < MAX_DIST) {
        const p = { x: center.x + dx*t, y: center.y + dy*t, z: center.z + dz*t };
        let d;
        try { d = fn(p); } catch (e) { break; }
        if (!isFinite(d)) break;
        const sign = d < 0 ? -1 : 1;
        // Track the LAST sign change, not the first — a non-convex shape
        // (a torus is the clearest example) can be crossed twice by one
        // ray: once entering the solid, once exiting the far side.
        // Stopping at the FIRST crossing silently reports the torus's
        // INNER tube radius instead of its true outer extent.
        if (lastSign !== null && sign !== lastSign) lastCrossing = t;
        lastSign = sign;
        t += STEP;
      }
      if (lastCrossing !== null) radii.push(lastCrossing);
    });

    if (radii.length === 0) return 1;
    // MAX, not average — this value is used as a conservative BOUNDING
    // radius (Auto-Fit sizing, camera framing) and must not undershoot an
    // anisotropic shape's true extent. Averaging silently blended a
    // capsule's long axis (1.5) with its short axes (~0.5) into ~0.7, and
    // did the same for a cube's face-normal distance (1.0) vs its true
    // corner distance (1.732).
    return radii.reduce((a, b) => Math.max(a, b), 0);
  }

  /**
   * Find a point that is genuinely INSIDE the shape to sample radii from,
   * for primitives whose own local origin is not their centroid (Cone —
   * see estimateNodeRadius's comment). Cheap: only runs its probe when
   * nominalCenter isn't already comfortably inside (d < -0.05), which is
   * the common case for every OTHER primitive (sphere/box/cylinder/
   * capsule/torus are all origin-centered by construction) — those return
   * immediately with zero extra cost.
   *
   * Falls back to nominalCenter whenever the recentered guess doesn't
   * actually land inside the shape (e.g. a torus, whose origin sits in
   * the donut's hole and is genuinely outside the solid — its axis-
   * aligned bounding box is still symmetric about that origin, so the
   * probe below correctly reconstructs (0,0,0) and then discards it via
   * this same check, leaving torus's existing correct behavior intact).
   */
  _robustShapeCenter(fn, nominalCenter) {
    let dAtNominal;
    try { dAtNominal = fn(nominalCenter); } catch (e) { return nominalCenter; }
    if (isFinite(dAtNominal) && dAtNominal < -0.05) return nominalCenter;

    const AXES = [[1,0,0],[0,1,0],[0,0,1]];
    const MAX_DIST = 20, STEP = 0.05;
    const mins = { x: 0, y: 0, z: 0 };
    const maxs = { x: 0, y: 0, z: 0 };
    const axisKeys = ['x', 'y', 'z'];

    AXES.forEach(([dx, dy, dz], i) => {
      const key = axisKeys[i];
      [1, -1].forEach(sign => {
        let t = 0, lastInsideSign = null, crossing = null;
        while (t < MAX_DIST) {
          const p = {
            x: nominalCenter.x + dx * sign * t,
            y: nominalCenter.y + dy * sign * t,
            z: nominalCenter.z + dz * sign * t,
          };
          let d;
          try { d = fn(p); } catch (e) { break; }
          if (!isFinite(d)) break;
          const isInside = d < 0;
          if (lastInsideSign !== null && isInside !== lastInsideSign) crossing = t;
          lastInsideSign = isInside;
          t += STEP;
        }
        if (crossing !== null) {
          const signedCrossing = sign * crossing;
          if (sign > 0) maxs[key] = Math.max(maxs[key], signedCrossing);
          else mins[key] = Math.min(mins[key], signedCrossing);
        }
      });
    });

    const recentered = {
      x: nominalCenter.x + (mins.x + maxs.x) / 2,
      y: nominalCenter.y + (mins.y + maxs.y) / 2,
      z: nominalCenter.z + (mins.z + maxs.z) / 2,
    };
    let dAtRecentered;
    try { dAtRecentered = fn(recentered); } catch (e) { return nominalCenter; }
    return (isFinite(dAtRecentered) && dAtRecentered < 0) ? recentered : nominalCenter;
  }

  /**
   * Array-extent radius for Repeat / finite Tiling nodes — the analytic
   * counterpart to the generic sphere-trace above, which cannot see past
   * the nearest individual copy. Computes each axis's half-span from
   * (count-1)/2 * spacing, takes the largest axis, then adds the radius
   * of the underlying LEAF shape (recursing into whatever feeds this
   * array node's 'sdf' input via the same estimateNodeRadius — correctly
   * falling through to the generic sphere-trace for an ordinary
   * primitive, or recursing again if arrays are chained).
   *
   * This is a bounding-sphere APPROXIMATION (assumes the leaf's own
   * radius is roughly uniform in every direction and centered near its
   * own transform origin) — adequate for Auto-Fit's purpose (comfortably
   * fitting an array inside a region), not a tight/exact bound.
   */
  _estimateArrayRadius(nodeId, node) {
    const p = node.params;
    const cX = Math.max(1, Math.round(p.countX ?? 3));
    const cY = Math.max(1, Math.round(p.countY ?? 3));
    const cZ = Math.max(1, Math.round(p.countZ ?? 1));
    const sX = p.spacingX ?? p.periodX ?? 3;
    const sY = p.spacingY ?? p.periodY ?? 3;
    const sZ = p.spacingZ ?? p.periodZ ?? 3;

    const halfSpanX = ((cX - 1) / 2) * sX;
    const halfSpanY = ((cY - 1) / 2) * sY;
    const halfSpanZ = ((cZ - 1) / 2) * sZ;
    const maxHalfSpan = Math.max(halfSpanX, halfSpanY, halfSpanZ, 0);

    const edge = stateStore.nodeGraph.getIncomingEdge(nodeId, 'sdf');
    const leafRadius = edge ? this.estimateNodeRadius(edge.fromNode) : 1;

    return maxHalfSpan + leafRadius;
  }

/**
   * Compute a bounding sphere (center + radius) covering all evaluable
   * geometry nodes in the graph — the foundational math both `frameAll()`
   * and the orbit-camera system's framing distance depend on. Cached for
   * 30 frames (same pattern as _sceneHasAnimatedNodes) since it involves
   * an estimateNodeRadius() call per node.
   */
  computeSceneBoundingSphere() {
    if (this._boundingSphereCache && this._boundingSphereCacheCounter < 30) {
      this._boundingSphereCacheCounter++;
      return this._boundingSphereCache;
    }
    this._boundingSphereCacheCounter = 0;

    this.evaluator.graph = stateStore.nodeGraph;
    this.evaluator.invalidate();
    const graph = stateStore.nodeGraph;

    let minX=Infinity, minY=Infinity, minZ=Infinity;
    let maxX=-Infinity, maxY=-Infinity, maxZ=-Infinity;
    let found = false;

    graph.nodes.forEach((node, id) => {
      if (node.type === 'outputNode') return;
      let result;
      try { result = this.evaluator.evaluate(id); } catch (e) { return; }
      const fn = result?.sdf || result?.result;
      if (typeof fn !== 'function') return; // mapper/time/oscillator — no spatial extent

      let r  = this.estimateNodeRadius(id);
      let cx = node.transform?.posX ?? 0;
      let cy = node.transform?.posY ?? 0;
      let cz = node.transform?.posZ ?? 0;
      if (node.type === 'importedGeometry') {
        // An imported mesh's local origin is NOT its centre: use the mesh's own bounds through the node's transform.
        const s = this._importedWorldSphere(node);
        if (s) { cx = s.x; cy = s.y; cz = s.z; r = s.r; }
      }
      minX = Math.min(minX, cx-r); minY = Math.min(minY, cy-r); minZ = Math.min(minZ, cz-r);
      maxX = Math.max(maxX, cx+r); maxY = Math.max(maxY, cy+r); maxZ = Math.max(maxZ, cz+r);
      found = true;
    });

    const result = !found
      ? { center: { x:0, y:0, z:0 }, radius: 2 }
      : {
          center: { x:(minX+maxX)/2, y:(minY+maxY)/2, z:(minZ+maxZ)/2 },
          radius: Math.max(Math.sqrt((maxX-minX)**2 + (maxY-minY)**2 + (maxZ-minZ)**2) / 2, 0.5),
        };

    this._boundingSphereCache = result;
    return result;
  }

  /**
   * Distance from a bounding-sphere center at which the WHOLE sphere just
   * fits within the camera's vertical FOV, plus a small padding factor so
   * geometry doesn't touch the viewport edge exactly.
   */
  _framingDistance(radius) {
    const fovRad = (this.camera.fov * Math.PI) / 180;
    return (radius / Math.sin(fovRad / 2)) * 1.15;
  }

  /**
   * Reframe the camera to comfortably show all geometry, preserving the
   * CURRENT viewing angle (just pushes the camera back/forward and
   * recenters, rather than resetting to a canonical view). Animates over
   * ~350ms rather than snapping instantly.
   */
  frameAll(animate = true) {
    const { center, radius } = this.computeSceneBoundingSphere();
    const distance = this._framingDistance(radius);

    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (dir.lengthSq() < 1e-6) dir.set(0.6, 0.7, 1.0).normalize(); // degenerate fallback

    const newTarget = new THREE.Vector3(center.x, center.y, center.z);
    const newPos     = newTarget.clone().add(dir.multiplyScalar(distance));

    if (!animate) {
      this.camera.position.copy(newPos);
      this.controls.target.copy(newTarget);
      this.controls.update();
      return;
    }

    const startPos    = this.camera.position.clone();
    const startTarget = this.controls.target.clone();
    const startTime   = performance.now();
    const DURATION_MS = 350;

    const step = () => {
      const elapsed = performance.now() - startTime;
      const raw = Math.min(1, elapsed / DURATION_MS);
      const eased = raw * raw * (3 - 2 * raw); // smoothstep
      this.camera.position.lerpVectors(startPos, newPos, eased);
      this.controls.target.lerpVectors(startTarget, newTarget, eased);
      this.controls.update();
      if (raw < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /**
   * Sample ~sampleCount evenly-distributed directions around the scene's
   * bounding sphere, ray-march inward to find each direction's actual
   * surface hit, and score that point's mean curvature — producing a
   * curvature "interest map" the curvatureGuided orbit generator biases
   * toward. NOT recomputed per-frame (19 SDF evals × sampleCount is real
   * cost) — only when curvature-guided mode is activated or explicitly
   * refreshed via the UI's "Recompute Interest Map" button.
   */
  /**
   * Build a min-combined SDF directly from every evaluable top-level node,
   * bypassing the Output-node/edge-wiring requirement getRootSDF() has.
   * Used as a fallback for curvature sampling so it works even before the
   * user has ever clicked Render (a real, previously-unhandled case: e.g.
   * pressing R for curvature-guided orbit immediately after adding
   * primitives). Less precise than getRootSDF() for non-union graphs
   * (it doesn't respect intersection/difference operations between
   * top-level nodes — each node's OWN surface is included independently),
   * but adequate for viewpoint SCORING rather than exact geometry.
   */
  _combinedEvaluableSDF() {
    const graph = stateStore.nodeGraph;
    const fns = [];
    graph.nodes.forEach((node, id) => {
      if (node.type === 'outputNode') return;
      let result;
      try { result = this.evaluator.evaluate(id); } catch (e) { return; }
      const fn = result?.sdf || result?.result;
      if (typeof fn === 'function') fns.push(fn);
    });
    if (fns.length === 0) return null;
    if (fns.length === 1) return fns[0];
    return (pt) => {
      let d = Infinity;
      for (const fn of fns) d = Math.min(d, fn(pt));
      return d;
    };
  }

  /**
   * Sample ~sampleCount evenly-distributed directions around the scene's
   * bounding sphere, ray-march inward to find each direction's actual
   * surface hit, and score that point's curvature — producing a
   * curvature "interest map" the curvatureGuided orbit generator biases
   * toward. NOT recomputed per-frame (19 SDF evals × sampleCount is real
   * cost) — only when curvature-guided mode is activated or explicitly
   * refreshed via the UI's "Recompute Interest Map" button.
   *
   * @param {number} sampleCount
   * @param {'magnitude'|'mean'|'anisotropy'} [metric='magnitude']
   *   All three are Tier 1 (computeShapeOperator2x2) — identical 19-eval
   *   cost regardless of choice, since Sxx/Sxy/Syy yield all three with
   *   no extra SDF evaluations:
   *     'mean'       — (k1+k2)/2. Legacy behavior. Cancels to ~0 at a
   *                    saddle — kept for reachability, not recommended.
   *     'magnitude'  — √(k1²+k2²). DEFAULT. Catches saddles the mean
   *                    hides while still ranking ordinary bumps correctly
   *                    by strength.
   *     'anisotropy' — |k1−k2|. How directionally uneven curvature is,
   *                    independent of overall strength — zero on any
   *                    umbilic point no matter how curved, peaks exactly
   *                    at saddles/blend seams. Not yet consumed by an
   *                    adaptive resampler (no such system exists yet) —
   *                    exposed here as the first concrete use of it.
   */
  computeCurvatureInterestMap(sampleCount = 32, metric = 'magnitude') {
    const { center, radius } = this.computeSceneBoundingSphere();
    this.evaluator.graph = stateStore.nodeGraph;
    this.evaluator.invalidate();
    let sdf = this.evaluator.getRootSDF();
    if (!sdf) sdf = this._combinedEvaluableSDF();
    if (!sdf) return [];

    const eps = epsilonForScale(radius);
    const directions = fibonacciSphereSamples(sampleCount);
    const map = [];

    directions.forEach(dir => {
      const origin = {
        x: center.x - dir.x * radius * 1.8,
        y: center.y - dir.y * radius * 1.8,
        z: center.z - dir.z * radius * 1.8,
      };
      const hit = raymarchToSurface(sdf, origin, dir, radius * 4, eps);
      if (!hit) return;

      const frame = computeLocalFrame(sdf, hit, eps);
      if (!frame) return; // degenerate gradient here — skip (equiv. to a 0 score previously)

      const { Sxx, Sxy, Syy } = computeShapeOperator2x2(sdf, hit, frame, eps);

      let score;
      if (metric === 'mean') {
        score = Math.abs((Sxx + Syy) / 2);
      } else if (metric === 'anisotropy') {
        score = Math.sqrt((Sxx - Syy) ** 2 + 4 * Sxy * Sxy);
      } else {
        score = Math.sqrt(Sxx*Sxx + Syy*Syy + 2*Sxy*Sxy);
      }

      map.push({ dir, score });
    });

    const maxScore = map.reduce((m, s) => Math.max(m, s.score), 0) || 1;
    map.forEach(s => { s.score = s.score / maxScore; });

    this._curvatureInterestMap = map;
    this._curvatureInterestMetric = metric;
    return map;
  }

  /**
   * Start the pluggable orbit driver. Replaces OrbitControls.autoRotate
   * (which only does fixed-axis circular motion) — drives camera.position/
   * controls.target directly each frame using the selected generator.
   * @param {string} generatorKey  One of OrbitGenerators' keys
   * @param {object} params        Passed through to the generator
   */
  startOrbit(generatorKey = 'circular', params = {}) {
    if (generatorKey === 'curvatureGuided' && !this._curvatureInterestMap) {
      this.computeCurvatureInterestMap();
    }
    this._orbitGeneratorKey = generatorKey;
    this._orbitParams       = params;
    this._orbitStartTime    = performance.now();
    this._orbitActive       = true;
  }

  stopOrbit() {
    this._orbitActive = false;
  }

  isOrbitActive() {
    return this._orbitActive;
  }

  /** Called once per animation frame from _loop() when orbit is active. */
  _updateOrbit() {
    if (!this._orbitActive) return;
    const generator = OrbitGenerators[this._orbitGeneratorKey] || OrbitGenerators.circular;
    const t = (performance.now() - this._orbitStartTime) / 1000;

    const { theta, phi } = generator.generate(t, this._orbitParams, this._curvatureInterestMap);
    const dir = sphericalToDir(theta, phi);

    const { center, radius } = this.computeSceneBoundingSphere();
    const distance = this._framingDistance(radius);

    this.camera.position.set(
      center.x + dir.x * distance,
      center.y + dir.y * distance,
      center.z + dir.z * distance
    );
    this.controls.target.set(center.x, center.y, center.z);
    // NOTE: controls.update() is still called once per frame by the
    // existing _loop() body right after this — not duplicated here.
  }

  /**
   * Sphere-trace against ONE SPECIFIC node's own SDF (not the whole
   * combined scene) — used by embedNode's anchor-picking mode so a click
   * always anchors to the intended host, even if other geometry overlaps
   * it in the current view.
   */
  pickSurfacePointOnNode(nodeId, clientX, clientY) {
    this.camera.updateMatrixWorld(true);
    const dom  = this.renderer.domElement;
    const rect = dom.getBoundingClientRect();
    const ndcX =  ((clientX - rect.left) / rect.width)  * 2 - 1;
    const ndcY = -((clientY - rect.top)  / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera({ x: ndcX, y: ndcY }, this.camera);
    const ro = raycaster.ray.origin;
    const rd = raycaster.ray.direction;

    this.evaluator.graph = stateStore.nodeGraph;
    this.evaluator.invalidate();
    let result;
    try { result = this.evaluator.evaluate(nodeId); } catch (e) { return null; }
    const fn = result?.sdf || result?.result;
    if (typeof fn !== 'function') return null;

    const MAX_STEPS = 256, MAX_DIST = 100, EPS = 0.0005;
    let t = 0.01;
    for (let i = 0; i < MAX_STEPS; i++) {
      const p = { x: ro.x + rd.x * t, y: ro.y + rd.y * t, z: ro.z + rd.z * t };
      let d;
      try { d = fn(p); } catch (e) { break; }
      if (!isFinite(d)) break;
      if (d < EPS) return p;
      t += d;
      if (t > MAX_DIST) break;
    }
    return null;
  }

/**
   * Paint-stroke sampling — the drag-time counterpart to
   * pickSurfacePointOnNode. Sphere-traces ONE node's OWN composed SDF in
   * isolation (never the combined scene) and, on a hit, computes the full
   * local surface frame (normal + tangent + bitangent) there — tangent/
   * bitangent are what let a painted region later build its OWN
   * coordinate frame for embedNode's guest projection (see
   * surfaceMask.js:deriveEmbedFramesFromMask), instead of only gating an
   * anchor-centered one. Returns null on a miss (cursor dragged off the
   * shape) — callers must hold the previous sample rather than write NaN
   * into stroke data.
   */
  paintSampleAtScreenPosition(hostNodeId, clientX, clientY) {
    this.camera.updateMatrixWorld(true);
    const dom  = this.renderer.domElement;
    const rect = dom.getBoundingClientRect();
    const ndcX =  ((clientX - rect.left) / rect.width)  * 2 - 1;
    const ndcY = -((clientY - rect.top)  / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera({ x: ndcX, y: ndcY }, this.camera);
    const ro = raycaster.ray.origin;
    const rd = raycaster.ray.direction;

    const fn = this._isolatedSDF(hostNodeId);
    if (!fn) return null;

    const hit = raymarchToSurface(fn, ro, rd, 100, 0.0005);
    if (!hit) return null;

    const frame = computeLocalFrame(fn, hit, 0.001);
    if (!frame) return null;

    // Mask samples are stored in the node's OWN LOCAL space — matching
    // node.transform's local-to-world convention — so painting stays
    // attached to the shape if it's later moved, rotated, or scaled via
    // the Transform section, exactly like the shape's own geometry does.
    // This function ray-marches the fully-transformed (world-space) SDF,
    // since that's what the user is actually looking at and clicking on,
    // so the hit point/frame must be converted back to local space
    // before being recorded.
    const node = stateStore.nodeGraph.nodes.get(hostNodeId);
    const t = node?.transform;
    const localHit = t ? applyInverseTransform3D(hit, t) : hit;
    const localN   = t ? this._inverseRotateDirection(frame.normal,    t) : frame.normal;
    const localT   = t ? this._inverseRotateDirection(frame.tangent,   t) : frame.tangent;
    const localB   = t ? this._inverseRotateDirection(frame.bitangent, t) : frame.bitangent;

    return {
      x: localHit.x, y: localHit.y, z: localHit.z,
      nx: localN.x, ny: localN.y, nz: localN.z,
      tx: localT.x, ty: localT.y, tz: localT.z,
      bx: localB.x, by: localB.y, bz: localB.z,
      w: 1,
    };
  }

  /**
   * Rotate a direction vector (no translation, no pivot offset) by the
   * INVERSE of a node's transform rotation — the direction-vector
   * counterpart to applyInverseTransform3D, needed to convert a
   * world-space surface frame into the node's local space alongside the
   * point itself.
   */
  _inverseRotateDirection(dir, t) {
    const rx = t.rotateX ?? 0, ry = t.rotateY ?? 0, rz = t.rotateZ ?? 0;
    let x = dir.x, y = dir.y, z = dir.z;
    if (rz !== 0) {
      const c = Math.cos(-rz), s = Math.sin(-rz);
      const nx = x * c - y * s, ny = x * s + y * c;
      x = nx; y = ny;
    }
    if (ry !== 0) {
      const c = Math.cos(-ry), s = Math.sin(-ry);
      const nx =  x * c + z * s, nz = -x * s + z * c;
      x = nx; z = nz;
    }
    if (rx !== 0) {
      const c = Math.cos(-rx), s = Math.sin(-rx);
      const ny = y * c - z * s, nz = y * s + z * c;
      y = ny; z = nz;
    }
    return { x, y, z };
  }

  /**
   * Get the isolated (never combined-scene) SDF function for one node —
   * shared helper for paintSampleAtScreenPosition and the bake methods
   * below.
   */
  _isolatedSDF(nodeId) {
    this.evaluator.graph = stateStore.nodeGraph;
    let result;
    try { result = this.evaluator.evaluate(nodeId); } catch (e) { return null; }
    const fn = result?.sdf || result?.result;
    return typeof fn === 'function' ? fn : null;
  }

/**
   * Bake a raw painted stroke into the node's mask, merging it with
   * whatever strokes were already committed in this session.
   *
   * IMPORTANT — this deliberately does NOT run buildSurfaceGraph/BFS
   * flood-fill anymore. That growth step expanded a full 2D
   * neighborhood outward from EVERY point along the 1D stroke path (a
   * full ring in every tangent direction, not just perpendicular to the
   * path), which inherently thickens/fills an AREA rather than tracing
   * a clean STROKE — that was the actual root cause of the "patterned"/
   * beaded look, and no amount of smoothing the input path could fix it
   * since the distortion was introduced downstream of the input.
   *
   * Stroke width now comes entirely from evaluateMaskAt's own swept-tube
   * (segment) distance evaluation using falloffRadius — exactly like an
   * ordinary paint brush's stroke width, and exactly matching how live
   * 'euclidean' drag preview already worked. This also removes the BFS
   * growth's own real cost, which helps with the general paint-mode
   * performance goal.
   *
   * @param {number} nodeId
   * @param {Array}  rawStrokeSamplesLocal      This stroke's raw
   *   {x,y,z,nx,ny,nz,...} samples (paintSampleAtScreenPosition results),
   *   already in the node's LOCAL space.
   * @param {Array}  priorCommittedSamplesLocal Samples from strokes
   *   already committed earlier in this session (empty for the first
   *   stroke).
   * @param {number[]} priorStrokeBreaks        This mask's existing
   *   strokeBreaks, to be extended with a new break for this stroke.
   * @returns {boolean} true if the bake succeeded and the mask was updated.
   */
    bakeGeodesicMaskForNode(nodeId, rawStrokeSamplesLocal, priorCommittedSamplesLocal = [], priorStrokeBreaks = [], priorStrokeLengths = []) {
    const fn = this._isolatedSDF(nodeId); // world-space-in
    if (!fn || !rawStrokeSamplesLocal || rawStrokeSamplesLocal.length === 0) return false;

    const node = stateStore.nodeGraph.nodes.get(nodeId);
    if (!node) return false;
    const t = node.transform;

    const rawWorld = rawStrokeSamplesLocal.map(s => applyForwardTransform3D(s, t));
    const worldPath = rawWorld.length >= 3 ? this._movingAverage(rawWorld, 2) : rawWorld;
    const thisStrokeLocal = this._snapPointsToSurface(fn, worldPath, t);
    if (thisStrokeLocal.length === 0) return false;

    const mergedSamples = [...priorCommittedSamplesLocal, ...thisStrokeLocal];
    const mergedBreaks = priorCommittedSamplesLocal.length > 0
      ? [...priorStrokeBreaks, priorCommittedSamplesLocal.length]
      : [...priorStrokeBreaks];

    // TRUE arc length of THIS stroke, measured ONCE, right now, while it
    // is still at full/raw painted resolution. Every OLDER stroke's
    // length is carried through from priorStrokeLengths UNCHANGED, never
    // recomputed from priorCommittedSamplesLocal (which may already be
    // decimated from an earlier bake) — see arcLengthOfPoints' and
    // decimateOrderedPath's comments in surfaceMask.js for why
    // recomputing there was the actual root cause of strokes thinning
    // further with every additional stroke painted.
    const newStrokeLength = arcLengthOfPoints(thisStrokeLocal);
    const mergedStrokeLengths = [...priorStrokeLengths, newStrokeLength];

    const strokeCount = mergedBreaks.length + 1;
    const totalArcLength = mergedStrokeLengths.reduce((a, b) => a + (isFinite(b) ? b : 0), 0);
    const adaptiveCap = computeAdaptiveMaskCap(totalArcLength, strokeCount);
    const decimated = decimateOrderedPath(mergedSamples, mergedBreaks, adaptiveCap, mergedStrokeLengths);

    stateStore.nodeGraph.updateNodeMask(nodeId, 'mode', 'geodesic');
    stateStore.nodeGraph.updateNodeMask(nodeId, 'samples', decimated.samples);
    stateStore.nodeGraph.updateNodeMask(nodeId, 'strokeBreaks', decimated.strokeBreaks);
    stateStore.nodeGraph.updateNodeMask(nodeId, 'strokeLengths', decimated.strokeLengths);
    stateStore.nodeGraph.updateNodeMask(nodeId, 'enabled', true);
    return true;
  }

  /** Plain positional moving average over an ORDERED array of world-space
   *  points — pure smoothing, no surface awareness. Snapping back onto
   *  the true surface is a separate step (_snapPointsToSurface) so this
   *  stays simple and reusable. */
  _movingAverage(worldPoints, windowRadius = 2) {
    const n = worldPoints.length;
    return worldPoints.map((_, i) => {
      let sx = 0, sy = 0, sz = 0, count = 0;
      for (let k = -windowRadius; k <= windowRadius; k++) {
        const j = i + k;
        if (j < 0 || j >= n) continue;
        sx += worldPoints[j].x; sy += worldPoints[j].y; sz += worldPoints[j].z;
        count++;
      }
      return { x: sx / count, y: sy / count, z: sz / count };
    });
  }

  /** Snap each of a series of WORLD-space points back onto the true host
   *  surface, compute its local frame there, and convert to the host's
   *  own LOCAL space (matching how mask samples are stored). Shared by
   *  the smoothing path and by flood/click sampling. */
  _snapPointsToSurface(fn, worldPoints, hostTransform) {
    const out = [];
    for (const pt of worldPoints) {
      const snapped = snapToNearestSurface(fn, pt, 4, 0.001);
      const frame = computeLocalFrame(fn, snapped, 0.001);
      if (!frame) continue;
      const localPos = applyInverseTransform3D(snapped, hostTransform);
      const localN = this._inverseRotateDirection(frame.normal, hostTransform);
      const localT = this._inverseRotateDirection(frame.tangent, hostTransform);
      const localB = this._inverseRotateDirection(frame.bitangent, hostTransform);
      out.push({
        x: localPos.x, y: localPos.y, z: localPos.z,
        nx: localN.x, ny: localN.y, nz: localN.z,
        tx: localT.x, ty: localT.y, tz: localT.z,
        bx: localB.x, by: localB.y, bz: localB.z,
        w: 1,
      });
    }
    return out;
  }

  /**
   * Curvature-similarity flood select from a single clicked surface point.
   * A one-shot operation (not a drag) — a different GESTURE from the
   * brush tools, not merely a different falloff mode on the same one.
   *
   * @param {number} nodeId
   * @param {number} clientX
   * @param {number} clientY
   * @returns {boolean} true if the flood succeeded and mask was updated.
   */
  bakeCurvatureFloodMaskForNode(nodeId, clientX, clientY) {
    const fn = this._isolatedSDF(nodeId);
    if (!fn) return false;

    const sampleLocal = this.paintSampleAtScreenPosition(nodeId, clientX, clientY);
    if (!sampleLocal) return false;

    const node = stateStore.nodeGraph.nodes.get(nodeId);
    if (!node) return false;
    const t = node.transform;
    const mask = node.mask || createEmptyMask();
    const threshold = mask.curvatureThreshold ?? 0.15;
    const radius = mask.falloffRadius ?? 0.4;

    const sampleWorld = applyForwardTransform3D(sampleLocal, t);

    // The flood's own spatial reach isn't bounded by falloffRadius the way
    // the brush is — curvature similarity, not distance, decides extent —
    // so the graph is grown with a generous radius cap (guards against an
    // almost-uniform-curvature object flooding without bound) rather than
    // the mask's falloff radius.
    const FLOOD_SPATIAL_CAP = Math.max(radius * 6, 3.0);
    const graph = buildSurfaceGraph(fn, [sampleWorld], {
      stepSize: Math.max(radius / 5, 0.04),
      radius: FLOOD_SPATIAL_CAP,
      maxNodes: 400,
      timeBudgetMs: 30,
    });
    if (graph.nodes.length === 0) return false;

    const seedIdx = graph.seedIndices[0] ?? 0;
    const flood = curvatureFlood(graph, seedIdx, threshold);
    const bakedWorld = bakeCurvatureFloodSamples(graph, flood, threshold);
    if (bakedWorld.length === 0) return false;

    const bakedLocal = bakedWorld.map(s => {
      const localPos = applyInverseTransform3D(s, t);
      const localN   = this._inverseRotateDirection({ x: s.nx, y: s.ny, z: s.nz }, t);
      const localT   = this._inverseRotateDirection({ x: s.tx, y: s.ty, z: s.tz }, t);
      const localB   = this._inverseRotateDirection({ x: s.bx, y: s.by, z: s.bz }, t);
      return {
        x: localPos.x, y: localPos.y, z: localPos.z,
        nx: localN.x, ny: localN.y, nz: localN.z,
        tx: localT.x, ty: localT.y, tz: localT.z,
        bx: localB.x, by: localB.y, bz: localB.z,
        Sxx: s.Sxx, Sxy: s.Sxy, Syy: s.Syy,
        w: s.w,
      };
    });

    stateStore.nodeGraph.updateNodeMask(nodeId, 'mode', 'curvatureFlood');
    stateStore.nodeGraph.updateNodeMask(nodeId, 'strokeBreaks', []);
    stateStore.nodeGraph.updateNodeMask(nodeId, 'samples', decimateSamples(bakedLocal, MAX_MASK_SAMPLES));
    stateStore.nodeGraph.updateNodeMask(nodeId, 'enabled', true);
    return true;
  }

  /**
   * Briefly glow a node's mesh so the user is never confused about which
   * shape is the "host" while anchor-picking mode is armed. Falls back
   * gracefully for line-based primitives (Circle, RegularPolygon etc.,
   * which use THREE.LineBasicMaterial with no emissive channel) by
   * flashing their color instead.
   * @param {number} nodeId
   * @param {number} durationMs  Pass a very large value to hold the glow
   *   indefinitely (e.g. while a pick mode is armed); call
   *   clearHighlight(nodeId) to end it early.
   */
  highlightNode(nodeId, durationMs = 1200) {
    const entry = this.activePrimitives.find(p => p.instance.id === nodeId);
    if (!entry?.object) return;
    this.clearHighlight(nodeId);

    const affected = [];
    const applyGlow = (mat) => {
      if (!mat) return;
      if (mat.emissive) {
        affected.push({ mat, kind: 'emissive', orig: mat.emissive.clone() });
        mat.emissive.setHex(0xffee66);
      } else if (mat.color) {
        affected.push({ mat, kind: 'color', orig: mat.color.clone() });
        mat.color.setHex(0xffee66);
      }
    };

    entry.object.traverse
      ? entry.object.traverse(child => applyGlow(child.material))
      : applyGlow(entry.object.material);

    this._highlightState = this._highlightState || new Map();
    this._highlightState.set(nodeId, affected);

    if (durationMs < 1e8) {
      clearTimeout(this._highlightTimers?.get(nodeId));
      this._highlightTimers = this._highlightTimers || new Map();
      this._highlightTimers.set(nodeId, setTimeout(() => this.clearHighlight(nodeId), durationMs));
    }
  }

  clearHighlight(nodeId) {
    const affected = this._highlightState?.get(nodeId);
    if (affected) {
      affected.forEach(({ mat, kind, orig }) => {
        if (kind === 'emissive') mat.emissive.copy(orig);
        else mat.color.copy(orig);
      });
      this._highlightState.delete(nodeId);
    }
    clearTimeout(this._highlightTimers?.get(nodeId));
  }

  // ── Macro API (Phase B). UI wiring comes in Phase D. ──────────────────────

  /**
   * Freeze a node: bake its current result and attach it as node._macro.
   * Default materializer is a grid around the node. Pass options.bounds
   * ([x0,y0,z0,x1,y1,z1]) for infinite shapes such as tilings, and
   * options.resolution (default 48). options.materializer overrides both.
   */
  freezeNode(nodeId, options = {}) {
    const node = stateStore.nodeGraph.nodes.get(nodeId);
    if (!node) throw new Error(`freezeNode: node ${nodeId} does not exist`);
    let materializer = options.materializer;
    if (!materializer) {
      const r = this.estimateNodeRadius(nodeId) * 1.25 + 0.5;
      let c = { x: node.transform?.posX ?? 0, y: node.transform?.posY ?? 0, z: node.transform?.posZ ?? 0 };
      if (node.type === 'importedGeometry') {   // an imported mesh's own origin is not its centre
        const s = this._importedWorldSphere(node);
        if (s) c = { x: s.x, y: s.y, z: s.z };
      }
      const bounds = options.bounds ?? [c.x - r, c.y - r, c.z - r, c.x + r, c.y + r, c.z + r];
      materializer = gridMaterializer({ bounds, resolution: options.resolution ?? 48 });
    }
    node._macro = Macro.freeze(nodeId, this.macroContext, { ...options, materializer });
    node._macroStatus = { status: 'valid', reasons: [] };
    this.evaluator.invalidate();
    return node._macro;
  }

  rebakeNode(nodeId) {
    const node = stateStore.nodeGraph.nodes.get(nodeId);
    if (!node?._macro) throw new Error(`rebakeNode: node ${nodeId} has no frozen Macro`);
    node._macro.rebake(this.macroContext);
    node._macroStatus = { status: 'valid', reasons: [] };
    this.evaluator.invalidate();
    return node._macro;
  }

  unfreezeNode(nodeId) {
    const node = stateStore.nodeGraph.nodes.get(nodeId);
    if (!node) return;
    delete node._macro;
    delete node._macroStatus;
    this.evaluator.invalidate();
  }

  /** Full check (rebuilds IR), or null if the node is not frozen. */
  macroStatus(nodeId) {
    const node = stateStore.nodeGraph.nodes.get(nodeId);
    return node?._macro ? node._macro.status(this.macroContext) : null;
  }

  // ── Import support ────────────────────────────────────────────────────────

  /** Imports an STL file's bytes as an importedGeometry node, redraws and frames it. Used by the Import window and the console hook. */
  async importSTL(arrayBuffer, options = {}) {
    const { render = true, frame = true, ...rest } = options;
    if (rest.connectToOutput !== false) this._ensureOutputNode();   // a fresh scene has no Output node yet
    const out = await importSTLAsNode(stateStore.nodeGraph, arrayBuffer, rest);
    if (out.ok) {
      if (render) this._refreshView();
      if (frame) { this._boundingSphereCache = null; this.frameAll(false); }
    }
    return out;
  }

  /** World-space bounding sphere {x,y,z,r} of an imported mesh node: the mesh's own bounds through the node's transform. */
  _importedWorldSphere(node) {
    const asset = getImportedAsset(node.params && node.params.assetId);
    if (!asset) return null;
    const b = asset.geometry.bounds;
    const c = applyForwardTransform3D(
      { x: (b.min[0] + b.max[0]) / 2, y: (b.min[1] + b.max[1]) / 2, z: (b.min[2] + b.max[2]) / 2 }, node.transform || {});
    return { x: c.x, y: c.y, z: c.z, r: 0.5 * b.diagonal * Math.abs(node.transform?.scale ?? 1) };
  }

  /** Re-evaluate and redraw after the graph was changed from outside the UI (the importer, the console). */
  _refreshView() {
    this.evaluator.graph = stateStore.nodeGraph;
    this.evaluator.invalidate();
    this._boundingSphereCache = null;
    this._glslDirty = true;
    this._rayMarchDirty = true;
    if (this.renderMode !== 'marchingSquares') return;   // the GPU modes redraw by themselves once flagged dirty
    let out = null;
    stateStore.nodeGraph.nodes.forEach(n => { if (n.type === 'outputNode') out = n; });
    const root = out ? this.evaluator.getRootSDF() : null;
    if (root) this.renderSDF(root, out.params.renderMethod ?? 'contours (2D)');
    else if (this.currentSchur) { this._removeFromScene(this.currentSchur); this.currentSchur = null; }
  }

  /** Free the GPU buffers of a three.js object that has been removed from the scene for good. */
  _disposeObject3D(obj) {
    if (!obj || !obj.traverse) return;
    obj.traverse((child) => {
      if (child.geometry && child.geometry.dispose) child.geometry.dispose();
      const m = child.material;
      (Array.isArray(m) ? m : (m ? [m] : [])).forEach((mm) => { if (mm && mm.dispose) mm.dispose(); });
    });
  }

  _buildSchurObject(schur, method, sdfOverride = null, bounds2D = null, bounds3D = null, resolution = 150) {
    // Use caller-supplied bounds (from adaptive logic in renderSDF) if provided,
    // otherwise fall back to effective bounds computed from the output node's
    // boundsMin/boundsMax AND the output placement transform (posX/Y/Z,
    // rotateX/Y/Z). This ensures contour rendering, surface rendering, and
    // STL export never clip geometry that has been repositioned via the
    // output node's placement controls.
    bounds2D = bounds2D ?? this._getEffectiveBounds('2d');
    bounds3D = bounds3D ?? this._getEffectiveBounds('3d');

    // Clamp resolution to a safe integer range so bad values from the slider
    // never crash the marching-squares scan.
    const safeResolution = Math.max(20, Math.min(400, Math.round(resolution)));

    let sdfFn;
    if (sdfOverride) {
      sdfFn = sdfOverride;
    } else {
      this.evaluator.invalidate();
      const rootSDF = this.evaluator.getRootSDF();
      sdfFn = rootSDF || (schur ? (pt => schur.computeSDF(pt)) : () => Infinity);
    }

    // Real current time, threaded into the CPU 2D sampling calls below —
    // see meshCreator.marchingSquares' matching comment for why this
    // matters (any node animated via its closure's runtime `t` argument,
    // e.g. noiseDisplaceNode, was silently frozen at t=0 in this render
    // path without it).
    const renderTime = (performance.now() - this._startTime) / 1000;

    switch (method) {
      case "contours (2D)": {
        const loops = meshCreator.marchingSquares(
          sdfFn, bounds2D, safeResolution, renderTime
        );
        const geometry = meshCreator.buildLineSegments(loops);
        return new THREE.LineSegments(
          geometry,
          new THREE.LineBasicMaterial({ color: 0x3366ff })
        );
      }
      case "fill (2D)": {
        const loops = meshCreator.marchingSquares(
          sdfFn, bounds2D, safeResolution, renderTime
        );
        return meshCreator.createContourMesh(loops);
      }
      case "arcs": {
        const loops = meshCreator.marchingSquares(
          sdfFn, bounds2D, safeResolution, renderTime
        );
        const arcs = loops.flatMap(loop => meshCreator.fitArcs(loop));
        return meshCreator.createArcObject(arcs, { segments: 64 });
      }
      case "surface (3D)": {
        // surface (3D) uses its own resolution scale — marching cubes is
        // much more expensive than marching squares so we cap it at 80
        // regardless of the slider value to keep interactive performance.
        const meshResolution = Math.min(Math.round(safeResolution / 4), 80);
        return meshCreator.createSDFMesh(
          { computeSDF: sdfFn }, bounds3D,
          { resolution: meshResolution, wireframe: false, isoLevel: 0, time: renderTime }
        );
      }
      default:
        logger.warn(`Unknown render method: ${method}`);
        return new THREE.Group();
    }
  }

  /**
   * Compute a 2D bounding box [minX, minY, maxX, maxY] that covers all
   * geometry primitive nodes in the graph, plus a padding margin.
   *
   * Used by renderSDF to auto-expand the marching-squares scan area when
   * a primitive has been placed outside the Output node's current bounds.
   *
   * Plane is excluded — it is infinite and has no meaningful position-based
   * bounds. If the graph contains only a plane, the default [-4,4] is used.
   *
   * @param {NodeGraph} graph
   * @returns {[number,number,number,number]} [minX, minY, maxX, maxY]
   */
  _computeAdaptiveBounds(graph) {
    // Geometry types whose position params are meaningful for bounds computation.
    // Plane is intentionally omitted — it is infinite and has no finite extent.
    const BOUNDED_GEOM = new Set([
      'circle', 'regularPolygon', 'polytope', 'triangle', 'arc',
      'sphere', 'box', 'cylinder', 'capsule', 'torus', 'cone',
    ]);

    const PADDING = 2.0;  // units of extra margin beyond the outermost primitive

    let minX = Infinity,  minY = Infinity;
    let maxX = -Infinity, maxY = -Infinity;
    let foundAny = false;

    graph.nodes.forEach(node => {
      if (node.type === 'importedGeometry') {
        const s = this._importedWorldSphere(node);
        if (s) {
          minX = Math.min(minX, s.x - s.r); minY = Math.min(minY, s.y - s.r);
          maxX = Math.max(maxX, s.x + s.r); maxY = Math.max(maxY, s.y + s.r);
          foundAny = true;
        }
        return;
      }
      if (!BOUNDED_GEOM.has(node.type)) return;

      const p  = node.params;
      const t  = node.transform || {};
      const cx = t.posX ?? 0;
      const cy = t.posY ?? 0;

      // Estimate the rough half-extent of this primitive.
      // We take the most generous estimate from all known size parameters
      // so that we never accidentally clip a shape's boundary.
      let r = 1; // minimum 1 unit so even a zero-size node has some bounds
      if (p.radius !== undefined)      r = Math.max(r, p.radius);
      if (p.majorRadius !== undefined) r = Math.max(r, p.majorRadius + (p.minorRadius ?? 0.5));
      if (p.minorRadius !== undefined) r = Math.max(r, p.minorRadius);
      if (p.size !== undefined)        r = Math.max(r, p.size);
      if (p.width !== undefined)       r = Math.max(r, p.width  / 2);
      if (p.height !== undefined) {
      if (node.type === 'capsule') {
        r = Math.max(r, (p.height / 2) + (p.radius ?? 0));
      } else {
        r = Math.max(r, p.height / 2);
      }
    }
      if (p.depth !== undefined)       r = Math.max(r, p.depth  / 2);

      minX = Math.min(minX, cx - r);
      minY = Math.min(minY, cy - r);
      maxX = Math.max(maxX, cx + r);
      maxY = Math.max(maxY, cy + r);
      foundAny = true;
    });

    if (!foundAny) {
      // No bounded geometry in the graph — return the conservative default.
      return [-4, -4, 4, 4];
    }

    return [
      minX - PADDING,
      minY - PADDING,
      maxX + PADDING,
      maxY + PADDING,
    ];
  }

  /**
   * Run a coarse grid search over a large area to locate the SDF zero-crossing
   * when it is not present within the normal render bounds.
   *
   * This is called automatically by renderSDF when the pre-flight sign check
   * determines that all samples within the current bounds have the same sign —
   * meaning the surface exists somewhere but not here. Typical causes:
   *   - A twistNode or bendNode has relocated the geometry
   *   - A tilingNode creates copies at tiling-period offsets
   *   - A mobiusNode maps geometry to a distant region of the plane
   *
   * The search samples a (gridSize × gridSize) lattice over searchBounds,
   * then checks each 2×2 cell for a sign change (positive neighbour adjacent
   * to a negative neighbour). The bounding box of all sign-change cells is
   * returned, expanded by a small padding so the full-resolution marching
   * squares scan has room to trace the contour cleanly.
   *
   * Returns null if no sign change is found anywhere in the search area,
   * which means the geometry is genuinely invisible (e.g. rDifference of
   * two identical shapes produces an empty set with SDF > 0 everywhere).
   *
   * @param {Function} sdfFn           The SDF to search
   * @param {number[]} searchBounds    [minX,minY,maxX,maxY] — defaults to [-20,-20,20,20]
   * @param {number}   gridSize        Number of cells per axis — defaults to 30
   * @returns {number[]|null}          [minX,minY,maxX,maxY] of surface region, or null
   */
  _coarseSearchForSurface(
    sdfFn,
    searchBounds = [-20, -20, 20, 20],
    gridSize     = 30
  ) {
    // Pass 1: fine search within normal scene bounds.
    // Catches thin features (crescents, narrow intersections) that the coarser
    // large-area grid misses. Step ≈ 12/60 = 0.2 units.
    const fineResult = this._runCoarseGrid(sdfFn, [-6, -6, 6, 6], 60);
    if (fineResult) return fineResult;

    // Pass 2: coarser search over the full large area for displaced geometry.
    return this._runCoarseGrid(sdfFn, searchBounds, gridSize);
  }

  _runCoarseGrid(sdfFn, searchBounds, gridSize) {
    const [sMinX, sMinY, sMaxX, sMaxY] = searchBounds;
    const stepX = (sMaxX - sMinX) / gridSize;
    const stepY = (sMaxY - sMinY) / gridSize;

    // Sample every grid vertex once
    const vals = [];
    for (let i = 0; i <= gridSize; i++) {
      vals[i] = [];
      for (let j = 0; j <= gridSize; j++) {
        const x = sMinX + i * stepX;
        const y = sMinY + j * stepY;
        try {
          const v = sdfFn({ x, y, z: 0 });
          vals[i][j] = (isFinite(v) ? v : null);
        } catch (_) {
          vals[i][j] = null;
        }
      }
    }

    // Find every 2×2 cell that straddles the surface (sign change)
    let foundMinX =  Infinity,  foundMinY =  Infinity;
    let foundMaxX = -Infinity,  foundMaxY = -Infinity;
    let foundAny  = false;

    for (let i = 0; i < gridSize; i++) {
      for (let j = 0; j < gridSize; j++) {
        const v00 = vals[i][j];
        const v10 = vals[i + 1][j];
        const v01 = vals[i][j + 1];
        const v11 = vals[i + 1][j + 1];

        // Skip cells where any corner evaluation failed
        if (v00 === null || v10 === null || v01 === null || v11 === null) continue;

        const hasPositive = v00 > 0 || v10 > 0 || v01 > 0 || v11 > 0;
        const hasNegative = v00 < 0 || v10 < 0 || v01 < 0 || v11 < 0;

        if (hasPositive && hasNegative) {
          // This cell straddles the surface — record its extents
          const cellMinX = sMinX +  i      * stepX;
          const cellMinY = sMinY +  j      * stepY;
          const cellMaxX = sMinX + (i + 1) * stepX;
          const cellMaxY = sMinY + (j + 1) * stepY;

          foundMinX = Math.min(foundMinX, cellMinX);
          foundMinY = Math.min(foundMinY, cellMinY);
          foundMaxX = Math.max(foundMaxX, cellMaxX);
          foundMaxY = Math.max(foundMaxY, cellMaxY);
          foundAny  = true;
        }
      }
    }

    if (!foundAny) return null;

    // Add padding so the full-resolution scan has room on all sides.
    // Use at least 2× the coarse step size so the contour is never
    // right at the edge of the scan area.
    const pad = Math.max(stepX * 2, stepY * 2, 1.0);

    return [
      foundMinX - pad,
      foundMinY - pad,
      foundMaxX + pad,
      foundMaxY + pad,
    ];
  }

  _onResize() {
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.cameraManager.updateAspect(window.innerWidth, window.innerHeight);
    this.sdfRenderer.resize(window.innerWidth, window.innerHeight);
    this.rayMarchRenderer.resize(window.innerWidth, window.innerHeight);
    this._resizeGizmoOverlay();
  }

  _resizeGizmoOverlay() {
    if (!this._gizmoOverlay) return;
    this._gizmoOverlay.width  = window.innerWidth;
    this._gizmoOverlay.height = window.innerHeight;
  }

  /**
   * Re-render the current SchurComposition without rebuilding it.
   * Used when params change on an existing composition so the cascade
   * structure is preserved.
   * @param {string} method  render method string
   * @param {Function} sdfOverride  optional direct SDF function
   */

  /**
   * Render any SDF function directly to the scene without requiring
   * a currentSchur composition. Used for tiling, transform nodes etc.
   * Stores the result in this.currentSchur so rerender() works afterwards.
   */
  renderSDF(sdfFn, method = 'contours (2D)') {
    if (this.renderMode === 'glsl') {
      this._renderGLSL();
      return;
    }

    // ── Step 1: Resolve the live node graph and output node ───────────────
    // We need both to read current bounds and to persist any auto-expansions.
    const graph = this.evaluator?.graph ?? stateStore.nodeGraph;
    let outputNode = null;
    graph?.nodes?.forEach(n => { if (n.type === 'outputNode') outputNode = n; });

    // ── Step 2: Auto-expand bounds from primitive positions (Fix B) ───────
    // Read the Output node's current boundsMin/boundsMax. Compute the
    // bounding box of every connected geometry primitive. If any primitive
    // sits outside the current bounds, silently expand the bounds to include
    // it. We only ever EXPAND — never shrink — so user-set manual bounds
    // are always respected.
    //
    // This handles the common case: user places a shape at posX=6 but the
    // default boundsMax is 4. The scanner would never visit x=6 and the
    // shape would be invisible. This expansion fixes that transparently.
    let bounds2D;

    if (outputNode) {
      const currentMin = outputNode.params.boundsMin ?? -4;
      const currentMax = outputNode.params.boundsMax ??  4;

      const [aMinX, aMinY, aMaxX, aMaxY] = this._computeAdaptiveBounds(graph);

      // Take the most expansive of: user bounds, primitive-derived bounds
      const newMin = Math.min(currentMin, aMinX, aMinY);
      const newMax = Math.max(currentMax, aMaxX, aMaxY);

      // The flat view widens ITS OWN window to include every primitive. It does not write that into the Output node:
      // the Output bounds are the export's default region, so they must not depend on whether the flat view was drawn.
      const expanded = newMin < currentMin || newMax > currentMax;
      const finalMin = expanded ? Math.floor(newMin - 0.5) : currentMin;
      const finalMax = expanded ? Math.ceil(newMax + 0.5) : currentMax;
      this._viewBounds = { min: finalMin, max: finalMax };
      bounds2D = [finalMin, finalMin, finalMax, finalMax];
    } else {
      // No output node — fall back to default scan area
      bounds2D = [-4, -4, 4, 4];
    }

    // ── Step 3: Pre-flight sign check with coarse-search fallback (Fix A) ─
    // Sample seven points spread across the current bounds. If every point
    // has the same sign there is no zero-crossing in this region, meaning
    // the surface boundary is not here.
    //
    // When this happens we do NOT just warn and give up. We run a coarse
    // 30×30 search over a large area ([-20, 20]) to find where the surface
    // actually IS — for example when a bendNode or tilingNode has moved the
    // geometry to a location unrelated to the primitive's posX/posY. If the
    // coarse search finds the surface we auto-adjust the bounds and proceed
    // with a full-resolution scan in the correct region.
    //
    // Only if the coarse search also fails do we emit a readable warning
    // and give up — at that point the geometry is genuinely invisible
    // (e.g. rDifference of two identical shapes = empty set).
    try {
      this._emptyHint = null;
      const [bMinX, bMinY, bMaxX, bMaxY] = bounds2D;
      const midX = (bMinX + bMaxX) / 2;
      const midY = (bMinY + bMaxY) / 2;

      const preflightProbes = [
        { x: midX,         y: midY,         z: 0 },
        { x: bMaxX * 0.7,  y: midY,         z: 0 },
        { x: bMinX * 0.7,  y: midY,         z: 0 },
        { x: midX,         y: bMaxY * 0.7,  z: 0 },
        { x: midX,         y: bMinY * 0.7,  z: 0 },
        { x: bMaxX * 0.7,  y: bMaxY * 0.7,  z: 0 },
        { x: bMinX * 0.7,  y: bMinY * 0.7,  z: 0 },
      ];

      const preflightValues = preflightProbes
        .map(p => { try { return sdfFn(p); } catch(_) { return null; } })
        .filter(v => v !== null && isFinite(v));

      if (preflightValues.length > 0) {
        const allPositive = preflightValues.every(v => v > 0);
        const allNegative = preflightValues.every(v => v < 0);

        if (allPositive || allNegative) {
          // No zero-crossing in current bounds — run coarse search
          logger.info(
            `renderSDF: surface not found within bounds [${bMinX},${bMinY}]→` +
            `[${bMaxX},${bMaxY}]. Running coarse search over [-20, 20]…`
          );

          const foundBounds = this._coarseSearchForSurface(sdfFn);

          if (foundBounds) {
            // Surface located — adopt the found region as the scan bounds
            const [fMinX, fMinY, fMaxX, fMaxY] = foundBounds;
            bounds2D = foundBounds;

            // The found window belongs to the flat view only (see above); it is not written into the Output node.
            this._viewBounds = { min: Math.floor(Math.min(fMinX, fMinY) - 0.5), max: Math.ceil(Math.max(fMaxX, fMaxY) + 0.5) };

            logger.info(
              `renderSDF: surface found at ` +
              `[${fMinX.toFixed(2)}, ${fMinY.toFixed(2)}]→` +
              `[${fMaxX.toFixed(2)}, ${fMaxY.toFixed(2)}]. ` +
              `Bounds adjusted — re-rendering in correct region.`
            );
          } else {
            // Coarse search also found nothing — geometry is genuinely
            // invisible. Emit a plain-language explanation and continue
            // (the render will produce zero vertices, which is correct).
            // Nothing was seen on the coarse grids. That does NOT mean nothing will be drawn: a wall thinner than the grid spacing slips between the grid
            // points. The full-resolution scan below decides, and the warning (if any) comes after it, once we know whether anything was drawn.
            this._emptyHint = allPositive ? 'outside' : 'inside';
            // Fall through — attempt the render anyway. The user may have
            // deliberately unusual geometry or custom bounds set elsewhere.
          }
        }
        // Mixed signs: surface is within current bounds — proceed normally.
      }
    } catch (_) {
      // Pre-flight check must never crash the render, regardless of SDF errors.
    }

    // ── Step 4: Render ────────────────────────────────────────────────────
    // Remove the previous rendered object if any, then build and add the new one.
    if (this.currentSchur) {
      this._removeFromScene(this.currentSchur);
      this.currentSchur = null;
    }

    // Read the resolution from the output node so the slider value is honoured.
    // Falls back to 150 if the output node does not exist yet (first render
    // before _ensureOutputWired has run) or has no resolution param.
    let _renderResolution = 150;
    const _graph = this.evaluator?.graph;
    if (_graph) {
      _graph.nodes.forEach(n => {
        if (n.type === 'outputNode' && n.params?.resolution !== undefined) {
          _renderResolution = n.params.resolution;
        }
      });
    }

    const threeObj = this._buildSchurObject(null, method, sdfFn, bounds2D, null, _renderResolution);
    if (this._emptyHint) {
      let drawnVertices = 0;
      threeObj.traverse((o) => { if (o.geometry && o.geometry.attributes && o.geometry.attributes.position) drawnVertices += o.geometry.attributes.position.count; });
      if (drawnVertices === 0) {
        logger.warn(
          'renderSDF: the flat view found nothing to draw. It shows only the slice of the scene at z = 0, so a 3D shape that does not ' +
          'cross that slice is invisible here: try the GLSL or Ray March view. ' +
          (this._emptyHint === 'outside'
            ? 'The result may also really be empty, for example the difference of two identical shapes; for an intersection or a difference, check that the shapes overlap.'
            : 'The slice may be completely filled, with no boundary to draw.')
        );
      }
      this._emptyHint = null;
    }
    const entry    = {
      instance: { computeSDF: sdfFn, family: 'region' },
      type:     'schur',
      object:   threeObj,
    };
    this.currentSchur = entry;
    this._addToScene(entry);
  }

  /**
 * Automatic adaptive render scale for Ray March mode.
 *
 * Measures actual frame render time and adjusts the WebGL canvas
 * resolution to maintain a target frame rate. Works transparently
 * without user intervention — the system finds the right balance
 * between quality and performance for each scene automatically.
 *
 * Called once per frame from _renderRayMarch() after the render completes.
 */
_adaptRenderScale(scaleCap = 1.0) {
    const now = performance.now();

    const WARMUP_FRAMES = 45;
    this._warmupCounter = (this._warmupCounter ?? 0) + 1;
    if (this._warmupCounter <= WARMUP_FRAMES) {
      this._lastFrameTime = now;
      return;
    }

    if (this._lastFrameTime === undefined) {
      this._lastFrameTime = now;
      return;
    }

    const frameMs = now - this._lastFrameTime;
    this._lastFrameTime = now;

    if (!this._frameTimes) this._frameTimes = [];
    this._frameTimes.push(frameMs);
    const WINDOW = 8;
    if (this._frameTimes.length > WINDOW) this._frameTimes.shift();
    if (this._frameTimes.length < WINDOW) return;
    const avgMs = this._frameTimes.reduce((a, b) => a + b, 0) / this._frameTimes.length;

    const SLOW_MS    = 48;
    const RECOVER_MS = 22;
    const SCALE_STEP_DOWN = 0.015;
    const SCALE_STEP_UP   = 0.008;
    const SCALE_MIN = 0.80;
    // SCALE_MAX now respects the caller-supplied cap — see
    // _renderRayMarch's proactive animation-scale-cap comment for why
    // this can no longer be an unconditional 1.0. Without this, the
    // reactive recovery branch below would happily climb scale back
    // above the animation cap mid-animation, undoing the proactive drop
    // a few seconds later.
    const SCALE_MAX = scaleCap;
    const STABLE_WINDOWS_TO_RECOVER = 20;

    const currentScale = this._currentScale ?? 1.0;

    if (avgMs > SLOW_MS && currentScale > SCALE_MIN) {
      const newScale = Math.max(SCALE_MIN, currentScale - SCALE_STEP_DOWN);
      if (Math.abs(newScale - currentScale) > 0.001) {
        this._currentScale = newScale;
        this._stableWindowCount = 0;
        if (this.rayMarchRenderer.setRenderScale) {
          this.rayMarchRenderer.setRenderScale(newScale);
        }
      }
    } else if (avgMs < RECOVER_MS && currentScale < SCALE_MAX) {
      this._stableWindowCount = (this._stableWindowCount ?? 0) + 1;
      if (this._stableWindowCount >= STABLE_WINDOWS_TO_RECOVER) {
        const newScale = Math.min(SCALE_MAX, currentScale + SCALE_STEP_UP);
        if (Math.abs(newScale - currentScale) > 0.001) {
          this._currentScale = newScale;
          if (this.rayMarchRenderer.setRenderScale) {
            this.rayMarchRenderer.setRenderScale(newScale);
          }
        }
        this._stableWindowCount = 0;
      }
    } else {
      this._stableWindowCount = 0;
    }
  }

_adaptRenderScale2D(scaleCap = 1.0) {
    const now = performance.now();
    const WARMUP_FRAMES = 45;
    this._warmupCounter2D = (this._warmupCounter2D ?? 0) + 1;
    if (this._warmupCounter2D <= WARMUP_FRAMES) {
      this._lastFrameTime2D = now;
      return;
    }
    if (this._lastFrameTime2D === undefined) {
      this._lastFrameTime2D = now;
      return;
    }
    const frameMs = now - this._lastFrameTime2D;
    this._lastFrameTime2D = now;
    if (!this._frameTimes2D) this._frameTimes2D = [];
    this._frameTimes2D.push(frameMs);
    const WINDOW = 8;
    if (this._frameTimes2D.length > WINDOW) this._frameTimes2D.shift();
    if (this._frameTimes2D.length < WINDOW) return;
    const avgMs = this._frameTimes2D.reduce((a, b) => a + b, 0) / this._frameTimes2D.length;

    const SLOW_MS = 48, RECOVER_MS = 22;
    const SCALE_STEP_DOWN = 0.015, SCALE_STEP_UP = 0.008;
    const SCALE_MIN = 0.80;
    const SCALE_MAX = scaleCap;
    const STABLE_WINDOWS_TO_RECOVER = 20;

    const currentScale = this._currentScale2D ?? 1.0;

    if (avgMs > SLOW_MS && currentScale > SCALE_MIN) {
      const newScale = Math.max(SCALE_MIN, currentScale - SCALE_STEP_DOWN);
      if (Math.abs(newScale - currentScale) > 0.001) {
        this._currentScale2D = newScale;
        this._stableWindowCount2D = 0;
        if (this.sdfRenderer.setRenderScale) this.sdfRenderer.setRenderScale(newScale);
      }
    } else if (avgMs < RECOVER_MS && currentScale < SCALE_MAX) {
      this._stableWindowCount2D = (this._stableWindowCount2D ?? 0) + 1;
      if (this._stableWindowCount2D >= STABLE_WINDOWS_TO_RECOVER) {
        const newScale = Math.min(SCALE_MAX, currentScale + SCALE_STEP_UP);
        if (Math.abs(newScale - currentScale) > 0.001) {
          this._currentScale2D = newScale;
          if (this.sdfRenderer.setRenderScale) this.sdfRenderer.setRenderScale(newScale);
        }
        this._stableWindowCount2D = 0;
      }
    } else {
      this._stableWindowCount2D = 0;
    }
  }  

  /**
   * Estimate scene rendering complexity from the graph node structure.
   * Returns an appropriate starting render scale in [0.80, 0.92].
   * Heavy scenes start lower so the adaptive system finds equilibrium
   * faster with less visible jerkiness during the transition period.
   * Called once when entering Ray March mode.
   */
  _estimateSceneComplexity() {
    const graph = this.glslEvaluator?.graph ?? stateStore.nodeGraph;
    let weight = 0;

    graph.nodes.forEach(n => {
      switch (n.type) {
        case 'symmetryOrbitNode':
          weight += (n.params?.folds ?? 6) * 2;
          break;
        case 'symmetryFoldNode':
          weight += (n.params?.folds ?? 6);
          break;
        case 'noiseDisplaceNode':
          weight += n.params?.animated === 'yes' ? 4 : 2;
          break;
        case 'schurBlend':
          weight += 2;
          break;
        case 'rDifference':
          weight += 3;
          break;
        case 'repeatNode':
          weight += (n.params?.countX ?? 3) * (n.params?.countY ?? 3);
          break;
        case 'torus': case 'capsule':
          weight += 1;
          break;
        case 'embedNode':
          // Was previously unweighted entirely — a scene with an embed
          // started at the SAME initial scale as a bare primitive, even
          // though embedNode's per-pixel cost (multi-frame blend + sag
          // correction, and now a mandatory conservative march tier —
          // see _applyRayMarchQualityForSource) is substantial. Engrave
          // costs more than emboss (see the same file's tiering split).
          weight += n.params?.operation === 'engrave' ? 5 : 3;
          break;
        default:
          break;
      }
    });

    if (weight > 40) return 0.80;
    if (weight > 25) return 0.84;
    if (weight > 12) return 0.88;
    return 0.92;
  }

  /**
   * Scale factor for ambient-occlusion/soft-shadow sampling distances in
   * the ray march shader, derived from the SMALLEST embedNode depth
   * currently in the graph. The fixed AO/shadow sampling constants in
   * RayMarchRenderer's fragment shader were tuned around a "normal"
   * shape scale — a shallow engrave cavity is much smaller than that
   * scale, so those same fixed offsets over/under-sample relative to the
   * cavity's own size, which shows up as speckle/banding inside it.
   * Returns 1.0 (no change) when there is no embedNode in the graph, or
   * when its depth is at/above the constants' original tuning point
   * (0.35) — this is purely a downward adjustment for SHALLOW cavities,
   * never an upward one.
   */
  _computeEmbedDetailScale() {
    const graph = this.glslEvaluator?.graph ?? stateStore.nodeGraph;
    let minDepth = Infinity;
    graph.nodes.forEach(n => {
      if (n.type === 'embedNode') {
        const d = n.params?.depth ?? 0.35;
        if (d < minDepth) minDepth = d;
      }
    });
    if (!isFinite(minDepth)) return 1.0;
    return Math.min(1.0, Math.max(0.15, minDepth / 0.35));
  }

  /**
   * Set ray march quality parameters.
   * @param {number} maxSteps  Maximum sphere-tracing iterations (default 128)
   * @param {number} epsilon   Hit threshold (default 0.001)
   * @param {number} maxDist   Maximum ray travel distance (default 30)
   */
  setRayMarchQuality(maxSteps = 128, epsilon = 0.001, maxDist = 30) {
    this.rayMarchRenderer._maxSteps = maxSteps;
    this.rayMarchRenderer._epsilon  = epsilon;
    this.rayMarchRenderer._maxDist  = maxDist;
    // Recompile with new step count baked into shader
    this._lastRayMarchSource = null;
  }

  _applyRayMarchQualityForSource(fullSource) {
    // Judge only the node functions the graph generated (they start at the first
    // "float sdf_"), never the shared preamble, which defines every helper in every scene.
    const bodyStart = fullSource.search(/^float sdf_/m);
    const source = bodyStart >= 0 ? fullSource.slice(bodyStart) : fullSource;

    // A real CALL to rDifference, not its definition.
    const hasDifference = /\brDifference\(/.test(source);

    const hasRiskyMapper = (
      source.includes('exponentialMapper') ||
      source.includes('logarithmicMapper') ||
      source.includes('powerMapper')
    );

    // embedNode's generated comment line literally records its operation
    // — "// embedNode <id>  (emboss, ..." or "(engrave, ..." — so this is
    // a cheap, reliable way to tell the two apart without re-walking the
    // graph. ENGRAVE genuinely needs the harshest tier (its blend is a
    // difference-like combine at the seam, same non-Lipschitz class as
    // rDifference). EMBOSS (a smooth union at the seam) does NOT need
    // that same harshness — treating every embed as worst-case was
    // costing 2-3x the necessary per-pixel work on the common case,
    // which is exactly what turned "animated noise + one embed" into a
    // near-hang.
    const hasEmbed        = source.includes('embedNode');
    const hasEmbedEngrave = hasEmbed && (source.includes('(engrave,') || source.includes('(-rUnion(-dHost'));
    const hasEmbedEmbossOnly = hasEmbed && !hasEmbedEngrave;

    const hasWarp = !hasDifference && !hasRiskyMapper && !hasEmbed && (
      source.includes('twistNode')        ||
      source.includes('bendNode')         ||
      source.includes('noiseDisplaceNode')||
      source.includes('mobiusNode')       ||
      source.includes('symmetryOrbit')
    );

    let targetMaxSteps, targetStepScale, targetEpsilon, targetMaxDist;
    if (hasDifference || hasRiskyMapper || hasEmbedEngrave) {
      targetMaxSteps  = 256;
      targetStepScale = 0.25;
      targetEpsilon   = 0.0001;
      targetMaxDist   = 80.0;
    } else if (hasEmbedEmbossOnly) {
      // Meaningfully cheaper than the difference-class tier, still more
      // conservative than the generic warp tier — the multi-frame blend
      // and sag correction are non-trivial even for a union-style seam.
      targetMaxSteps  = 192;
      targetStepScale = 0.45;
      targetEpsilon   = 0.0003;
      targetMaxDist   = 50.0;
    } else if (hasWarp) {
      targetMaxSteps  = 192;
      targetStepScale = 0.55;
      targetEpsilon   = 0.0005;
      targetMaxDist   = 40.0;
    } else {
      targetMaxSteps  = 128;
      targetStepScale = 0.85;
      targetEpsilon   = 0.001;
      targetMaxDist   = 30.0;
    }

    if (this.rayMarchRenderer._maxSteps !== targetMaxSteps) {
      this.rayMarchRenderer._maxSteps = targetMaxSteps;
      this._lastRayMarchSource = null;
    }
    this.rayMarchRenderer._stepScale = targetStepScale;
    this.rayMarchRenderer._epsilon   = targetEpsilon;
    this.rayMarchRenderer._maxDist   = targetMaxDist;
  }
  
  /**
   * Switch between 'marchingSquares' and 'glsl' render modes.
   * Toggles visibility of the Three.js canvas and the SDFRenderer canvas.
   * @param {'marchingSquares'|'glsl'} mode
   */
  setRenderMode(mode) {
    this.renderMode = mode;

    // Force shader recompile on every mode switch
    this._lastGLSLSource     = null;
    this._lastRayMarchSource = null;

    // Mark both render paths dirty so the loop renders at least one frame
    // in the new mode immediately after switching.
    this._glslDirty      = true;
    this._rayMarchDirty  = true;

    // Reset camera key caches so the first frame after a mode switch
    // always renders regardless of camera position.
    this._lastGLSLCamKey = null;
    this._lastRMCamKey   = null;

    // Reset adaptive render scale state when entering Ray March mode.
    if (mode === 'rayMarch') {
      // Start at WARMUP_SCALE rather than 1.0. This serves two purposes:
      //   1. The first frame (shader compilation) won't look like a full
      //      resolution frame that then abruptly drops — it starts slightly
      //      reduced and only the user who's looking carefully would notice.
      //   2. Integrated Intel graphics will immediately get some relief from
      //      the very first rendered frame, rather than starting at full
      //      resolution and thrashing down to a working scale over the first
      //      few seconds.
      // The warmup counter suppresses adaptation for the first ~1.5 seconds,
      // so this initial scale persists quietly until the GPU has settled.
      // If the GPU is fast enough, recovery begins after ~5 more seconds
      // and the scale climbs gradually back toward 1.0.
      const WARMUP_SCALE = this._estimateSceneComplexity();
      this._currentScale      = WARMUP_SCALE;
      this._lastFrameTime     = undefined;
      this._stableWindowCount = 0;
      this._warmupCounter     = 0;
      this._frameTimes        = [];
      if (this.rayMarchRenderer.setRenderScale) {
        this.rayMarchRenderer.setRenderScale(WARMUP_SCALE);
      }
    } else {
      // Restore native resolution when leaving Ray March mode so GLSL
      // and Marching Squares modes are not affected by a reduced scale.
      this._currentScale  = 1.0;
      this._warmupCounter = 0;
      this._frameTimes    = [];
      if (this.rayMarchRenderer.setRenderScale) {
        this.rayMarchRenderer.setRenderScale(1.0);
      }
    }

    // Same adaptive-scale machinery, mirrored for 2D GLSL mode.
    if (mode === 'glsl') {
      const WARMUP_SCALE_2D = this._estimateSceneComplexity();
      this._currentScale2D      = WARMUP_SCALE_2D;
      this._lastFrameTime2D     = undefined;
      this._stableWindowCount2D = 0;
      this._warmupCounter2D     = 0;
      this._frameTimes2D        = [];
      if (this.sdfRenderer.setRenderScale) {
        this.sdfRenderer.setRenderScale(WARMUP_SCALE_2D);
      }
    } else {
      this._currentScale2D  = 1.0;
      this._warmupCounter2D = 0;
      this._frameTimes2D    = [];
      if (this.sdfRenderer.setRenderScale) {
        this.sdfRenderer.setRenderScale(1.0);
      }
    }

    const threeCanvas = this.renderer?.domElement;

    // Hide all GPU canvases first, then show the correct one
    this.sdfRenderer.hide();
    this.rayMarchRenderer.hide();

    if (mode === 'glsl') {
      // 2D GLSL mode: Three.js canvas hidden, GLSL canvas shown
      if (threeCanvas) {
        threeCanvas.style.opacity       = '0';
        threeCanvas.style.pointerEvents = 'none';
      }
      this.sdfRenderer.show();

    } else if (mode === 'rayMarch') {
      // 3D ray march mode: Three.js canvas hidden, ray march canvas shown.
      // OrbitControls is attached to the mount element (not the canvas)
      // so camera orbit works regardless of canvas visibility.
      if (threeCanvas) {
        threeCanvas.style.opacity       = '0';
        threeCanvas.style.pointerEvents = 'none';
      }
      this.rayMarchRenderer.show();

    } else {
      // marchingSquares: Three.js canvas fully visible
      if (threeCanvas) {
        threeCanvas.style.opacity       = '1';
        threeCanvas.style.pointerEvents = 'auto';
      }
    }
  }

  /**
   * Compile and render the current node graph using the GLSL pipeline.
   * Called by the animation loop on every frame when renderMode === 'glsl',
   * and explicitly after a compose or param change in GLSL mode.
   *
   * _graphIsRenderable() is checked first so that frames where the graph
   * is empty or incompletely wired exit immediately with no computation
   * and no console output. The warning below only fires when the graph
   * is fully wired but generation still returned nothing — which is a
   * genuine unexpected condition worth reporting.
   */
  _renderGLSL() {
    this._glslDirty = true;
    const time = (performance.now() - this._startTime) / 1000;

    if (!this._graphIsRenderable()) { if (this.sdfRenderer.releaseAllTextures) this.sdfRenderer.releaseAllTextures(); return; }

    const { source, uniforms, vecUniforms, intUniforms, rootFn } = this.glslEvaluator.generate(time, '2d');

    if (!source || !rootFn) {
      console.warn(
        'SDFRenderer: graph is wired but GLSLEvaluator produced no source. ' +
        'Check that all nodes between the geometry and the output node are ' +
        'of supported types and that their ports are correctly connected.'
      );
      return;
    }

    if (source !== this._lastGLSLSource) {
      if (this._onCompileStart) this._onCompileStart();
      const compileStart = performance.now();
      const result = this.sdfRenderer.compile(source);
      if (this._onCompileEnd) this._onCompileEnd(performance.now() - compileStart);
      if (!result.ok) {
        console.error('SDFRenderer compile error:\n', result.error);
        return;
      }
      this._lastGLSLSource = source;
      logger.info('SDFRenderer: shader compiled successfully.');
    }

    const animatingNow2D = this._sceneHasAnimatedNodes();
    const animationScaleCap2D = animatingNow2D ? 0.65 : 1.0;
    if ((this._currentScale2D ?? 1.0) > animationScaleCap2D) {
      this._currentScale2D = animationScaleCap2D;
      if (this.sdfRenderer.setRenderScale) {
        this.sdfRenderer.setRenderScale(animationScaleCap2D);
      }
    }

    this.sdfRenderer.render(uniforms, time, null, null, vecUniforms, intUniforms);

    this._adaptRenderScale2D(animationScaleCap2D);
  }

  /**
   * Compile and render using the ray march renderer.
   * Called by the animation loop on every frame when renderMode === 'rayMarch'.
   *
   * _graphIsRenderable() is checked before any call to generate() so that
   * frames where the graph is empty or incompletely wired produce no output
   * and no console noise. The warning block below this check only fires
   * when the graph is fully wired but 3D generation still returned nothing,
   * which is a genuine unexpected condition worth surfacing.
   *
   * Step quality is adapted automatically based on which SDF operations
   * appear in the generated source string. Non-Lipschitz operations (rDifference,
   * space-warping transforms) require smaller step sizes and more iterations
   * than clean union/intersection scenes. The required maxSteps value is baked
   * into the GLSL loop bound, so changes to it force a full shader recompile.
   */
    _renderRayMarch() {
    // BUGFIX: this used to set `this._rayMarchDirty = true;` as its own
    // first line — meaning the very frame that just consumed the dirty
    // flag (setting it false in _loop()'s check, immediately above the
    // _renderRayMarch() call) had it flipped straight back to true before
    // the NEXT frame's check ever ran. That made the condition in _loop()
    // (`camMoved || this._rayMarchDirty || this._sceneHasAnimatedNodes()`)
    // permanently true regardless of whether anything actually changed —
    // defeating the entire point of the dirty-flag skip described in this
    // method's own header comment ("Skip the render entirely when the
    // camera is stationary, no params changed, and no animated nodes
    // exist"). Every other call site that needs an immediate re-render
    // (setRenderMode(), NodeCanvas._renderInPlace(), the paint-drag path)
    // either sets _rayMarchDirty = true explicitly beforehand or calls
    // this method directly — none of them depended on this self-set.
    const time = (performance.now() - this._startTime) / 1000;

    if (!this._graphIsRenderable()) { if (this.rayMarchRenderer.releaseAllTextures) this.rayMarchRenderer.releaseAllTextures(); return; }

    const { source, uniforms, vecUniforms, intUniforms, rootFn } = this.glslEvaluator.generate(time, '3d');
    if (!source || !rootFn) {
      console.warn(
        'RayMarchRenderer: graph is wired but GLSLEvaluator produced no 3D source. ' +
        'Check that all nodes in the graph are supported in 3D ray march mode ' +
        'and that their ports are correctly connected to the output node.'
      );
      return;
    }

    if (source !== this._lastRayMarchSource) {
      this._applyRayMarchQualityForSource(source);
      if (source !== this._lastRayMarchSource) {
        if (this._onCompileStart) this._onCompileStart();
        const compileStart = performance.now();
        const result = this.rayMarchRenderer.compile(source);
        if (this._onCompileEnd) this._onCompileEnd(performance.now() - compileStart);
        if (!result.ok) {
          console.error('RayMarchRenderer compile error:\n', result.error);
          return;
        }
        this._lastRayMarchSource = source;
        logger.info('RayMarchRenderer: shader compiled.');
      }
    }

    const animatingNow = this._sceneHasAnimatedNodes();
    const animationScaleCap = animatingNow ? 0.65 : 1.0;
    if ((this._currentScale ?? 1.0) > animationScaleCap) {
      this._currentScale = animationScaleCap;
      if (this.rayMarchRenderer.setRenderScale) {
        this.rayMarchRenderer.setRenderScale(animationScaleCap);
      }
    }

    this.rayMarchRenderer.setDetailScale(this._computeEmbedDetailScale());
    this.rayMarchRenderer.syncCamera(this.camera, this.controls);
    this.rayMarchRenderer.render(uniforms, time, vecUniforms, intUniforms);

    this._adaptRenderScale(animationScaleCap);
  }

  rerender(method, sdfOverride = null) {
    if (this.renderMode === 'glsl') {
      this._renderGLSL();
      return;
    }

    if (!this.currentSchur) return;

    this._removeFromScene(this.currentSchur);

    // Read resolution from the output node so the slider is honoured on
    // re-renders triggered by param changes (e.g. moving a shape).
    let _rerenderResolution = 150;
    const _graph = this.evaluator?.graph;
    if (_graph) {
      _graph.nodes.forEach(n => {
        if (n.type === 'outputNode' && n.params?.resolution !== undefined) {
          _rerenderResolution = n.params.resolution;
        }
      });
    }

    const threeObj = this._buildSchurObject(
      this.currentSchur.instance,
      method,
      sdfOverride,
      null,
      null,
      _rerenderResolution
    );
    this.currentSchur.object = threeObj;
    this._addToScene(this.currentSchur);
  }

  /**
   * Reconstruct a primitive instance and Three.js mesh from a serialized
   * node graph entry. Used by the load handler to restore visual objects
   * after graph.deserialize() has restored the node structure.
   *
   * Unlike addPrimitive(), this uses the node's existing ID (forceId) so
   * that edges in the restored graph continue to point at valid nodes.
   *
   * @param {object} node  A NodeInstance from the restored NodeGraph
   * @returns {{ instance, type, object }|null}
   */
  _rebuildPrimitiveFromNode(node) {
    const p  = node.params;
    const id = node.id;
    let prim, type, object;

    switch (node.type) {
      case 'circle': {
        prim = new CirclePrimitive({ id, radius: p.radius ?? 1, posX: p.posX ?? 0, posY: p.posY ?? 0 });
        type = 'circle';
        break;
      }
      case 'regularPolygon': {
        prim = new RegularPolygonPrimitive({ id, sides: p.sides ?? 6, size: p.size ?? 1, rotation: p.rotation ?? 0, posX: p.posX ?? 0, posY: p.posY ?? 0 });
        type = 'regularPolygon';
        break;
      }
      case 'polytope': {
        prim = new PolytopePrimitive({ id, vertices: p.vertices, posX: p.posX ?? 0, posY: p.posY ?? 0, rotation: p.rotation ?? 0 });
        type = 'polytope';
        break;
      }
      case 'sphere': {
        prim = new SpherePrimitive({ id, radius: p.radius ?? 1, posX: p.posX ?? 0, posY: p.posY ?? 0, posZ: p.posZ ?? 0 });
        type = 'sphere';
        break;
      }
      case 'box': {
        prim = new BoxPrimitive({ id, width: p.width ?? 2, height: p.height ?? 2, depth: p.depth ?? 2, posX: p.posX ?? 0, posY: p.posY ?? 0, posZ: p.posZ ?? 0 });
        type = 'box';
        break;
      }
      case 'cylinder': {
        prim = new CylinderPrimitive({
          id,
          radius: p.radius ?? 1,
          height: p.height ?? 2,
          capped: p.capped !== 'no',
          axis:   p.axis   ?? 'Y',
          posX:   p.posX   ?? 0,
          posY:   p.posY   ?? 0,
          posZ:   p.posZ   ?? 0,
        });
        type = 'cylinder';
        break;
      }
      case 'capsule': {
      prim = new CapsulePrimitive({
        id,
        radius: p.radius ?? 0.5,
        height: p.height ?? 2,
        posX:   p.posX   ?? 0,
        posY:   p.posY   ?? 0,
        posZ:   p.posZ   ?? 0,
      });
      type = 'capsule';
      break;
    }
      case 'torus': {
        prim = new TorusPrimitive({ id, majorRadius: p.majorRadius ?? 2, minorRadius: p.minorRadius ?? 0.5, posX: p.posX ?? 0, posY: p.posY ?? 0, posZ: p.posZ ?? 0 });
        type = 'torus';
        break;
      }
      case 'cone': {
        prim = new ConePrimitive({
          id,
          radius: p.radius ?? 1,
          height: p.height ?? 2,
          axis:   p.axis   ?? 'Y',
          posX:   p.posX   ?? 0,
          posY:   p.posY   ?? 0,
          posZ:   p.posZ   ?? 0,
        });
        type = 'cone';
        break;
      }
      case 'plane': {
        prim = new InfinitePlanePrimitive({ id, nx: p.nx ?? 0, ny: p.ny ?? 1, nz: p.nz ?? 0, offset: p.offset ?? 0 });
        type = 'plane';
        break;
      }
      default:
        return null;
    }

    // Register in stateStore (so the evaluator can find it by ID)
    stateStore.addShape(prim);

    // Create Three.js mesh proxy
    object = prim.createObject();

    // Registering the shape above may put a fresh, default node into the graph under the same id. That replaces the loaded node and
    // wipes its transform, its painted region and any setting the constructor does not take. Put the loaded node back.
    if (stateStore.nodeGraph.nodes.get(id) !== node) stateStore.nodeGraph.nodes.set(id, node);
    this._applyNodeTransformToMesh(id, object);

    return { instance: prim, type, object };
  }

  /**
   * Register a newly created primitive as a node in the node graph.
   * Uses forceId so the node graph ID matches the primitive instance ID,
   * allowing graph.addEdge(prim.id, ...) to work directly.
   * @param {SolidPrimitive|RegionPrimitive} prim
   * @param {string} nodeType  The NODE_TYPES key e.g. 'circle', 'sphere'
   * @param {object} params    The node params (mirrors prim properties)
   */
  _registerPrimInGraph(prim, nodeType, params, uiPos = { x: 0, y: 0 }) {
    const graph = stateStore.nodeGraph;
    // Only register if not already present (idempotent)
    if (!graph.nodes.has(prim.id)) {
      graph.addNode(nodeType, { ...params, ...(this._pendingExtraParams || {}) }, uiPos, prim.id);
    }
  }


  
  /**
   * Returns true only when the graph is in a state where GLSL generation
   * is worth attempting — meaning an output node exists AND has at least
   * one incoming connection on its 'sdf' port.
   *
   * This method is called at the top of _renderGLSL() and _renderRayMarch()
   * before any call to glslEvaluator.generate(). Both of those methods are
   * called by the animation loop on every frame (~60 fps). Without this
   * guard, every frame where the graph is empty or incompletely wired would
   * call generate(), get nothing back, and emit a console warning — producing
   * hundreds of warnings per second during normal states such as canvas
   * cleared, mid-construction, or right after stateStore.clear().
   *
   * The check intentionally costs very little: two Map iterations and a
   * single array-length check. It returns early as soon as any condition
   * fails, so the common empty-graph case exits after the first check.
   *
   * Four distinct graph states and their expected behaviour:
   *
   *   State 1 — graph has no nodes at all.
   *     The canvas was just cleared or the app just started.
   *     Expected: silent return, no warning. This is normal.
   *
   *   State 2 — graph has nodes but no output node.
   *     The user has added primitives or blends but has not yet added
   *     (or the load path has not yet created) an output node.
   *     Expected: silent return, no warning. Still normal mid-construction.
   *
   *   State 3 — output node exists but its 'sdf' port has no incoming edges.
   *     The user has added a primitive and an output node but has not yet
   *     connected them.
   *     Expected: silent return, no warning. Still normal mid-construction.
   *
   *   State 4 — output node exists AND has at least one incoming sdf edge.
   *     The graph is fully wired. Generation should succeed.
   *     If generate() still returns null, something is wrong with the
   *     evaluator or with the node types in the graph. In this state only
   *     does the caller emit a warning.
   *     Expected: attempt generation; warn if it returns nothing.
   *
   * @returns {boolean}
   */
  _graphIsRenderable() {
    // Always read from the evaluator's current graph reference so this check
    // sees the same graph that generate() will read from.
    const graph = this.glslEvaluator?.graph ?? stateStore.nodeGraph;

    // State 1: no graph object at all, or graph has zero nodes.
    if (!graph || graph.nodes.size === 0) return false;

    // State 2: locate the output node.
    let outputNode = null;
    graph.nodes.forEach(node => {
      if (node.type === 'outputNode') outputNode = node;
    });
    if (!outputNode) return false;

    // State 3: output node exists but has no incoming sdf connections.
    // getAllIncomingEdges returns every edge whose toPort matches 'sdf'
    // and whose toNode matches the output node id. An empty result means
    // no geometry has been wired to the output yet.
    const incoming = graph.getAllIncomingEdges?.(outputNode.id, 'sdf') ?? [];
    if (incoming.length === 0) return false;

    // State 4: output node is present and wired — generation is warranted.
    return true;
  }

  /**
   * Returns true if the node graph contains at least one 3D geometry node
   * or a bridge node (extrude/revolve) that produces 3D output.
   * Used by the export panel to decide whether to enable the STL button.
   */
  _sceneHas3D() {
    const TYPES_3D = new Set([
      'sphere', 'box', 'cylinder', 'capsule', 'torus', 'cone', 'plane',
      'extrudeNode', 'revolveNode', 'importedGeometry',
    ]);
    let found = false;
    stateStore.nodeGraph.nodes.forEach(n => {
      if (TYPES_3D.has(n.type)) found = true;
    });
    return found;
  }

  /**
   * Read the output node's boundsMin/boundsMax AND placement params
   * (posX/Y/Z, rotateX/Y/Z), and return effective world-space scan bounds
   * for marching squares (2D) or marching cubes / ray march (3D).
   *
   * Bounds are shifted by the placement translation exactly, and expanded
   * to a bounding sphere if any rotation is present — this guarantees that
   * geometry repositioned via the output drawer's placement sliders is
   * never clipped during rendering or STL export.
   *
   * @param {'2d'|'3d'} dims
   * @returns {number[]}
   *   2D: [minX, minY, maxX, maxY]
   *   3D: [minX, minY, minZ, maxX, maxY, maxZ]
   */
  _getEffectiveBounds(dims) {
    let outputNode = null;
    this.evaluator?.graph?.nodes?.forEach(n => {
      if (n.type === 'outputNode') outputNode = n;
    });
    const p    = outputNode?.params ?? {};
    const vb = this._viewBounds;   // the flat view's own widened window (see renderSDF); never written into the Output node
    const bMin = Math.min(p.boundsMin ?? -4, vb ? vb.min : Infinity);
    const bMax = Math.max(p.boundsMax ??  4, vb ? vb.max : -Infinity);

    if (dims === '3d') {
      const b = computeWorldBounds3D(bMin, bMax, p);
      if (b.expanded) {
        logger.info(
          'Render bounds expanded to cover rotation from the output ' +
          'placement transform — effective resolution will appear coarser.'
        );
      }
      return [b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ];
    } else {
      const b = computeWorldBounds2D(bMin, bMax, p);
      if (b.expanded) {
        logger.info(
          'Render bounds expanded to cover rotation from the output ' +
          'placement transform — effective resolution will appear coarser.'
        );
      }
      return [b.minX, b.minY, b.maxX, b.maxY];
    }
  }

  /**
   * Export the current scene as a binary STL file for 3D printing.
   *
   * Process:
   *   1. Get the root SDF from the CPU evaluator (same path as marching squares).
   *   2. Determine 3D scan bounds from the output node or fall back to [-4,4]³.
   *   3. Run marching cubes at the requested resolution to extract a triangle mesh.
   *   4. Encode the mesh as binary STL.
   *   5. Trigger a browser download.
   *
   * Why CPU evaluator not GLSL:
   *   The CPU evaluator supports every node type including mapper nodes.
   *   GLSL source is generated but not easily sampled from JavaScript.
   *   The CPU path is the correct choice for mesh extraction.
   *
   * Resolution guide (passed as parameter from the UI):
   *   64  — fast, suitable for previewing printability (~262k cells)
   *   96  — good balance for most scenes
   *   128 — high detail, may take 2-5 seconds on complex scenes (~2M cells)
   *
   * @param {number} resolution   Cells per axis (default 64)
   * @param {Function} onProgress Optional callback(fraction 0-1) for progress
   */
  async _exportSTL(resolution = 64, onProgress = null, options = {}) {
    const { force = false, topologyTolerance = null } = options;

    // ── Step 1: get root SDF ──────────────────────────────────────────────
    this.evaluator.invalidate();
    let sdfFn = null;
    try {
      sdfFn = this.evaluator.getRootSDF();
    } catch(e) {
      console.error('STL export: evaluator error:', e.message);
      return { ok: false, error: e.message };
    }

    if (!sdfFn) {
      return { ok: false, error: 'No renderable SDF found. Wire geometry to the output node first.' };
    }

    // ── Step 2: determine 3D scan bounds ─────────────────────────────────
    // Effective bounds already account for the output placement transform
    // (translation shift, rotation expansion) via _getEffectiveBounds.
    // Add a small margin on top so surface features at the exact boundary
    // are captured.
    const [ex0, ey0, ez0, ex1, ey1, ez1] = this._getEffectiveBounds('3d');
    const margin = (ex1 - ex0) * 0.05;
    const bounds = [
      ex0 - margin, ey0 - margin, ez0 - margin,
      ex1 + margin, ey1 + margin, ez1 + margin,
    ];

    // ── Step 3: run marching cubes ────────────────────────────────────────
    // This is synchronous and can take 1-5 seconds for high resolutions.
    // We use a setTimeout(0) to let the UI update (show the toast) before
    // the blocking computation starts.
    let triangles;
    try {
      triangles = marchingCubes(sdfFn, bounds, resolution);
    } catch(e) {
      console.error('STL export: marching cubes error:', e.message);
      return { ok: false, error: e.message };
    }

    if (triangles.length === 0) {
      return { ok: false, error: 'No surface found within the scan bounds. Try widening the scan bounds in Render Settings.' };
    }

    // ── Step 3.5: topology sanity check ────────────────────────────────────
    // A non-watertight or non-manifold mesh will fail slicing (Cura,
    // PrusaSlicer, etc.) or slice into garbage — 3D printing genuinely
    // requires a closed, manifold mesh. This ALWAYS runs; whether it BLOCKS
    // the export is controlled by `force`.
    //
    // Weld tolerance is derived from the marching-cubes GRID SPACING at
    // this resolution/bounds, not topology.js's own generic 1e-5 default —
    // two triangles' shared-edge vertices from adjacent cells can only ever
    // differ by floating-point operation-order noise (see topology.js's own
    // header note on this), which is many orders of magnitude smaller than
    // the grid cell size regardless of scene scale. A fixed absolute
    // tolerance would be wrong for a scene scanned at a very different
    // absolute scale than 1e-5 happens to suit.
    const gridSpacing = Math.max(
      (bounds[3]-bounds[0]) / resolution,
      (bounds[4]-bounds[1]) / resolution,
      (bounds[5]-bounds[2]) / resolution,
    );
    const weldTolerance = topologyTolerance ?? Math.max(gridSpacing * 1e-4, 1e-9);

    let topology = null;
    try {
      topology = analyzeMeshTopology(triangles, { tolerance: weldTolerance });
    } catch (e) {
      // A topology-analysis failure should never itself block export — it's
      // a diagnostic, not a correctness dependency of the STL file itself.
      console.warn('STL export: topology analysis failed, proceeding without it:', e.message);
    }

    if (topology && !topology.watertight && !force) {
      return {
        ok: false,
        requiresConfirmation: true,
        topology,
        error:
          `Mesh is not watertight — ${topology.boundaryEdgeCount} open boundary edge(s)` +
          (topology.nonManifoldEdgeCount > 0 ? `, ${topology.nonManifoldEdgeCount} non-manifold edge(s)` : '') +
          (topology.nonManifoldVertexCount > 0 ? `, ${topology.nonManifoldVertexCount} non-manifold vertex/vertices` : '') +
          `. Most slicers (Cura, PrusaSlicer, Bambu Studio) require a closed, manifold mesh and will ` +
          `either reject this file or silently produce a broken print. Widen the scan bounds if the ` +
          `shape pokes outside them, or re-export with force to proceed anyway.`,
      };
    }

    // ── Step 4: encode as binary STL ─────────────────────────────────────
    let buffer;
    try {
      buffer = trianglesToSTL(triangles);
    } catch(e) {
      console.error('STL export: serialisation error:', e.message);
      return { ok: false, error: e.message };
    }

    // ── Step 5: download ──────────────────────────────────────────────────
    const ts       = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `isoline-${ts}.stl`;
    downloadSTL(buffer, filename);

    const sizeKB   = Math.round(buffer.byteLength / 1024);
    const triCount = triangles.length;
    console.info(
      `STL export complete: ${triCount.toLocaleString()} triangles, ` +
      `${sizeKB.toLocaleString()} KB → ${filename}` +
      (topology ? ` — watertight: ${topology.watertight}, manifold: ${topology.manifold}, genus: ${topology.genus ?? 'n/a'}` : '')
    );

    return { ok: true, triangles: triCount, sizeKB, filename, topology };
  }

  // ── Export: thin wrappers around the export run in src/export/surfaceExtraction.js (the dialog in NodeCanvas.js uses them) ──
  _exportTime() { return this._lastRenderedTime ?? this.evaluator._time ?? 0; }

  /** Blocks that can be exported on their own: everything that makes a shape (not mappers, time blocks or the Output node). */
  listExportableBlocks() {
    const out = [];
    stateStore.nodeGraph.nodes.forEach((n, id) => {
      if (n.type === 'outputNode' || /Mapper$/.test(n.type) || n.type === 'timeNode' || n.type === 'oscillatorNode') return;
      out.push({ id, type: n.type });
    });
    return out;
  }

  exportPreflight(options = {}) { return surfaceExtraction.preflightExport(stateStore.nodeGraph, { time: this._exportTime(), ...options }); }

  exportRun(options = {}) { return surfaceExtraction.exportScene(stateStore.nodeGraph, { time: this._exportTime(), ...options }); }

  _ensureOutputNode() {
    let outputNode = null;
    stateStore.nodeGraph.nodes.forEach(node => {
      if (node.type === 'outputNode') outputNode = node;
    });
    if (!outputNode) {
      outputNode = stateStore.nodeGraph.addNode('outputNode', {
        renderMethod: 'contours (2D)',
        resolution:   150,
        boundsMin:    -4,
        boundsMax:     4
      }, { x: 1400, y: 200 });
    }
    return outputNode;
  }

  _wireCompositionGraph(schur, bases) {
    try {
      const outputNode = this._ensureOutputNode();

      const getOutPort = (shape) =>
        shape.type === 'schur-composition' ? 'result' : 'sdf';

      if (bases[0]) {
        stateStore.nodeGraph.addEdge(
          bases[0].id, getOutPort(bases[0]),
          schur.id, 'sdfA'
        );
      }
      if (bases[1]) {
        stateStore.nodeGraph.addEdge(
          bases[1].id, getOutPort(bases[1]),
          schur.id, 'sdfB'
        );
      }
      stateStore.nodeGraph.addEdge(schur.id, 'result', outputNode.id, 'sdf');

      logger.info(`NodeGraph wired: ${bases.map(b => b.id).join(',')} → ${schur.id} → output`);
    } catch (e) {
      logger.warn(`NodeGraph wiring skipped: ${e.message}`);
    }
  }
}