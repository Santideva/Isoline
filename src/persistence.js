// persistence.js

import Dexie from 'dexie';
import { stateStore } from './state/stateStore.js';
import { logger } from './utils/logger.js';
import { ComplexShape2D } from './Geometry/ComplexShape2d.js';
import { ComplexPrimitive2D } from './Primitives/ComplexPrimitive2d.js';
import { TrianglePrimitive, ArcPrimitive } from './Primitives/primaryDerivativePrimitives.js';
import {
  exportAssetRecord, importAssetRecord, exportVolumeRecord, importVolumeRecord,
  getImportedAsset, getImportedAssetVolume,
} from './import/ImportGeometry.js';
import { Macro } from './hseg/Macro.js';
import { canonicalStringify } from './utils/fingerprint.js';
// =============================================================================
// 1. SETUP: Initialize Dexie Database and Define Schema
// =============================================================================

// Create a new Dexie database instance.
const db = new Dexie('MathShapeDB');

// Define the database schema for version 1:
// - 'shapes' table: stores each shape record with primary key 'id',
//   and indexes on 'type' and 'createdAt' (to support ordering and querying).
// - 'metadata' table: stores scene-level metadata as key-value pairs.
db.version(1).stores({
  shapes: 'id, type, createdAt',
  metadata: 'key'
});

db.version(2).stores({
  shapes:   'id, type, createdAt',
  metadata: 'key',
  scenes:   'name'
});

// Version 3: the library. Models and their baked 3D data get their own tables (keyed by content fingerprint),
// and each scene lists the library items it needs, so unused items can be found and removed.
db.version(3).stores({
  shapes:   'id, type, createdAt',
  metadata: 'key',
  scenes:   'name, *assetIds',
  assets:   'id, kind, savedAt',
  blobs:    'key, assetId',
});

// Version 4: frozen parts (Macros) live in the library too. A scene lists the ones it uses (macroIds), and a library item
// lists the models it needs (deps), so nothing is removed while something still uses it.
db.version(4).stores({
  shapes:   'id, type, createdAt',
  metadata: 'key',
  scenes:   'name, *assetIds, *macroIds',
  assets:   'id, kind, savedAt, *deps',
  blobs:    'key, assetId',
});

// =============================================================================
// 2. TYPE DETECTION AND UTILITY FUNCTIONS
// =============================================================================

/**
 * determineShapeType
 * Robustly determines the type of shape, using multiple strategies.
 * The order is:
 * 1. Specific primitives: TrianglePrimitive and ArcPrimitive.
 * 2. ComplexShape2D: if it is a line segment then 'line', otherwise 'complexShape'.
 * 3. ComplexPrimitive2D.
 * 4. Composite shapes (if blendParams exists).
 * 5. Fallback to an explicit shape.type (if provided) or the constructor name.
 */
function determineShapeType(shape) {
  let resolvedType = '';

  // 1. Specific primitives
  if (shape instanceof TrianglePrimitive) {
    resolvedType = 'triangle';
    logger.debug(`Shape ID ${shape.id || 'unknown'}: Detected as TrianglePrimitive.`);
  } else if (shape instanceof ArcPrimitive) {
    resolvedType = 'arc';
    logger.debug(`Shape ID ${shape.id || 'unknown'}: Detected as ArcPrimitive.`);
  }
  // 2. ComplexShape2D handling
  else if (shape instanceof ComplexShape2D) {
    resolvedType = shape.isLineSegment ? 'line' : 'complexShape';
    logger.debug(`Shape ID ${shape.id || 'unknown'}: Detected as ComplexShape2D (${resolvedType}).`);
  }
  // 3. ComplexPrimitive2D handling
  else if (shape instanceof ComplexPrimitive2D) {
    resolvedType = 'complexPrimitive';
    logger.debug(`Shape ID ${shape.id || 'unknown'}: Detected as ComplexPrimitive2D.`);
  }
  // 4. Composite/tessellation shapes based on blendParams
  else if (shape.blendParams && shape.blendParams.primitives && Array.isArray(shape.blendParams.primitives)) {
    resolvedType = 'composite';
    logger.debug(`Shape ID ${shape.id || 'unknown'}: Detected as composite (via blendParams).`);
  }
  // 5. Fallback: if an explicit type property exists, then use it
  else if (shape.type && typeof shape.type === 'string') {
    resolvedType = shape.type;
    logger.debug(`Shape ID ${shape.id || 'unknown'}: Falling back to explicit shape.type: ${resolvedType}.`);
  }
  // 6. Check constructor name as a last resort
  else if (shape.constructor && shape.constructor.name) {
    resolvedType = shape.constructor.name.toLowerCase();
    logger.debug(`Shape ID ${shape.id || 'unknown'}: Falling back to constructor name: ${resolvedType}.`);
  }
  // 7. Last resort generic type
  else {
    resolvedType = 'generic';
    logger.debug(`Shape ID ${shape.id || 'unknown'}: Unable to determine type. Defaulting to generic.`);
  }

  logger.debug(`Final determined type for shape ID ${shape.id || 'unknown'}: ${resolvedType}`);
  return resolvedType;
}

/**
 * extractBasicParameters
 * Extracts fundamental parameters from any shape for fallback serialization.
 */
function extractBasicParameters(shape) {
  const params = {};

  // Extract universal properties
  if (shape.position !== undefined) {
    params.position = {
      x: shape.position.x || 0,
      y: shape.position.y || 0
    };
  }

  if (shape.size !== undefined) params.size = shape.size;
  if (shape.rotation !== undefined) params.rotation = shape.rotation;

  if (shape.color !== undefined) {
    params.color = { ...shape.color };
  }

  // Add constructor name for better deserialization
  params._shapeClass = shape.constructor ? shape.constructor.name : null;

  // Extract common shape-specific properties
  if (shape.type === 'triangle' || shape instanceof TrianglePrimitive) {
    if (shape.cornerRounding !== undefined) params.cornerRounding = shape.cornerRounding;
    if (shape.edgeSmoothness !== undefined) params.edgeSmoothness = [...shape.edgeSmoothness];
  } else if (shape.type === 'arc' || shape instanceof ArcPrimitive) {
    if (shape.radius !== undefined) params.radius = shape.radius;
    if (shape.startAngle !== undefined) params.startAngle = shape.startAngle;
    if (shape.endAngle !== undefined) params.endAngle = shape.endAngle;
    if (shape.segments !== undefined) params.segments = shape.segments;
    if (shape.thickness !== undefined) params.thickness = shape.thickness;
  }

  return params;
}

// =============================================================================
// 3. CAPTURE & FILTER FUNCTIONS
// =============================================================================

/**
 * captureVisualState
 * Iterates over all shapes in stateStore.sessionShapes and marks those
 * that are currently rendered as persistent.
 */
export function captureVisualState() {
  let flaggedCount = 0;
  try {
    stateStore.sessionShapes.forEach(shape => {
      try {
    // Skip the default shape with ID of 1
    if (shape.rendered === true && shape.id !== 1) {
      shape.persistent = true;
      flaggedCount++;
    }
      } catch (error) {
        logger.error(`Error flagging shape ${shape.id}: ${error.message}`);
      }
    });
    logger.info(`Successfully flagged ${flaggedCount} shapes as persistent`);
    return flaggedCount > 0;
  } catch (error) {
    logger.error(`Failed to capture visual state: ${error.message}`);
    return false;
  }
}

/**
 * getOrderedPersistentShapes
 * Filters the shapes marked as persistent and returns an array ordered by creation time.
 */
export function getOrderedPersistentShapes() {
  try {
    const persistentShapes = Array.from(stateStore.sessionShapes)
      .filter(shape => shape.persistent === true);
    const orderedShapes = persistentShapes.sort((a, b) => a.createdAt - b.createdAt);
    logger.info(`Retrieved ${orderedShapes.length} persistent shapes, ordered by creation time`);
    return orderedShapes;
  } catch (error) {
    logger.error(`Failed to get ordered persistent shapes: ${error.message}`);
    return [];
  }
}

// =============================================================================
// 4. SERIALIZATION FUNCTION
// =============================================================================

/**
 * serializeShapesForStorage
 * Creates a serializable representation of the persistent shapes along with scene metadata.
 * It first checks if the shape's constructor has a static getSerializableParameters method.
 * Otherwise, it falls back in this order:
 * 1. If the shape is an instance of ComplexShape2D, extract its vertices, metric, and blend parameters.
 * 2. Else if the shape is an instance of ComplexPrimitive2D, extract its metric and color.
 * 3. Else, fall back to generic extraction (e.g., size, position, rotation, and color).
 */
export function serializeShapesForStorage() {
  try {
    const orderedShapes = getOrderedPersistentShapes();

    if (orderedShapes.length === 0) {
      logger.warn("No persistent shapes found to serialize");
      return null;
    }

    logger.info(`Starting serialization for ${orderedShapes.length} shapes`);

    const serializableShapes = orderedShapes.map(shape => {
      try {
        let parameters = {};
        const shapeId = shape.id || 'unknown-id';
        const shapeType = determineShapeType(shape);
        let dependencyRefs = null;
        
        // 1. Gather SchurComposition dependencies if applicable
        if (shapeType === 'schur-composition') {
          dependencyRefs = Array.from(stateStore.dependencyMap.get(shapeId) || []);
        }        

        if (!shapeType || shapeType === 'generic') {
          logger.warn(`Shape with ID ${shapeId} has no defined type. Using ${shapeType}`);
        }

        // 1. Use static getSerializableParameters if defined on the constructor
        if (shape.constructor && typeof shape.constructor.getSerializableParameters === 'function') {
          try {
            logger.debug(`Using static getSerializableParameters from ${shape.constructor.name} for shape ${shapeId} of type ${shapeType}`);
            parameters = shape.constructor.getSerializableParameters(shape);
          } catch (serializeError) {
            logger.warn(`Error in static serialization for ${shapeId}: ${serializeError.message}`);
            parameters = extractBasicParameters(shape);
          }
        }
        // 2. Fallback for ComplexShape2D if static method is not defined
        else if (shape instanceof ComplexShape2D && shape.vertices) {
          logger.info(`Serializing ComplexShape2D with ID ${shapeId}`);
          parameters.vertices = shape.vertices.map(v => ({
            position: { x: v.position.x, y: v.position.y },
            color: v.color
          }));
          if (shape.metric !== undefined) {
            parameters.metric = { ...shape.metric };
          }
          if (shape.blendParams !== undefined) {
            parameters.blendParams = { ...shape.blendParams };
            // Store references to blended primitives
            if (shape.blendParams.primitives && Array.isArray(shape.blendParams.primitives)) {
              parameters.blendParams.primitiveRefs = shape.blendParams.primitives.map(p => p.id);
            }
          }
        }
        // 3. Fallback for ComplexPrimitive2D
        else if (shape instanceof ComplexPrimitive2D) {
          logger.info(`Serializing ComplexPrimitive2D with ID ${shapeId}`);
          parameters.metric = { ...shape.metric };
          parameters.color = { ...shape.color };
          if (shape.distanceMapper && shape.distanceMapper.name) {
            parameters.distanceMapper = shape.distanceMapper.name;
          }
        }
        // 4. Generic fallback
        else {
          logger.warn(`Using generic fallback serialization for shape ${shapeId} of type ${shapeType}`);
          parameters = extractBasicParameters(shape);
        }

        // Always include the constructor name for better type restoration
        parameters._shapeClass = shape.constructor ? shape.constructor.name : null;

        logger.debug(`Shape ${shapeId} of type ${shapeType} serialized with parameters: ${JSON.stringify(parameters)}`);

        return {
          id: shapeId,
          type: shapeType,
          createdAt: shape.createdAt,
          data: parameters,
          distanceMapperName:
            shape.distanceMapperName ||
            (shape.distanceMapper && shape.distanceMapper.name) ||
            'identity',
          // existing blend refs
          primitiveRefs: parameters.blendParams?.primitiveRefs || [],
          // new Schur dependency refs
          dependencyRefs:  dependencyRefs                      
        };
      } catch (shapeError) {
        logger.error(`Error serializing shape ${shape.id}: ${shapeError.message}`, shapeError);
        return null;
      }
    }).filter(shape => shape !== null);

    const sceneMetadata = {
      version: '1.0',
      timestamp: Date.now(),
      mappingConfig: {
        selectedMappingType: stateStore.selectedMappingType,
        blendFactor: stateStore.blendFactor,
        timeFrequency: stateStore.timeFrequency,
        recursionLimit: stateStore.recursionLimit,
        amplitude: stateStore.amplitude,
        polyCoeffs: stateStore.mappingParams ? stateStore.mappingParams.polyCoeffs : [0, 1, 0],
        a: stateStore.mappingParams ? stateStore.mappingParams.a : 1,
        b: stateStore.mappingParams ? stateStore.mappingParams.b : 1,
        c: stateStore.mappingParams ? stateStore.mappingParams.c : 0,
        e: stateStore.mappingParams ? stateStore.mappingParams.e : 0
      }
    };

    logger.info(`Successfully serialized ${serializableShapes.length} shapes`);
    return { shapes: serializableShapes, metadata: sceneMetadata };
  } catch (error) {
    logger.error(`Failed to serialize shapes: ${error.message}`, error);
    return null;
  }
}

// =============================================================================
// 5. SAVE AND LOAD FUNCTIONS USING DEXIE
// =============================================================================

/**
 * _legacySaveScene
 * Original shape-based save — used internally by autoSaveAndGarbageCollect.
 */
async function _legacySaveScene(sceneName = 'default') {
  try {
    const captured = captureVisualState();
    if (!captured) {
      logger.warn("No shapes were flagged as persistent during capture");
      return false;
    }

    const serializedData = serializeShapesForStorage();
    if (!serializedData) {
      logger.error("Failed to serialize visual state");
      return false;
    }

    await db.shapes.clear();
    await db.metadata.clear();
    await db.shapes.bulkPut(serializedData.shapes);
    await db.metadata.put({ key: 'scene', value: { sceneName, ...serializedData.metadata } });

    resetPersistenceFlags();

    logger.info(`Visual state saved successfully as scene '${sceneName}'`);
    return true;
  } catch (error) {
    logger.error(`Failed to save visual state: ${error.message}`);
    return false;
  }
}

/**
 * _legacyLoadScene (internal)
 * Original shape-based load — called by the new loadScene when passed the old signature.
 */
async function _legacyLoadScene({ clearVisuals, createVisual, triggerRender }) {
  try {
    // 1️⃣ Clear in-memory shapes
    stateStore.clear();

    // 2️⃣ Clear all Three.js visuals
    clearVisuals();

    // 3️⃣ Fetch saved shapes and metadata
    const savedShapes = await db.shapes.toArray();
    const metaRecord  = await db.metadata.get('scene');

    if (!savedShapes || savedShapes.length === 0) {
      logger.warn("No scene data found in IndexedDB");
      return false;
    }

    // 4️⃣ First pass: deserialize into stateStore and create visuals
    const shapesMap = new Map();
    for (const record of savedShapes) {
      const shape = stateStore.createShapeFromSerialized(record.type, record.data);
      shape.id        = record.id;
      shape.createdAt = record.createdAt;
            
      if (!shape) {
        logger.warn(`Failed to deserialize shape record ${record.id}`);
        continue;
      }

      // restore identifiers and timestamp
      shape.id        = record.id;
      shape.createdAt = record.createdAt;

      // restore any custom mapper name (optional)
      if (record.distanceMapperName) {
        shape.distanceMapperName = record.distanceMapperName;
      }

      // add to session
      stateStore.addShape(shape);
      shapesMap.set(record.id, shape);

      // delegate actual mesh/line creation and scene.add
      createVisual(shape);

      logger.debug(`Loaded and visualized shape ${shape.id} of type ${record.type}`);
    }

    // 5️⃣ Second pass: reconnect composite primitives by ID
    for (const record of savedShapes) {
      const refIds = record.data?.blendParams?.primitiveRefs;
      if (!refIds || !Array.isArray(refIds)) continue;

      const composite = shapesMap.get(record.id);
      if (composite && typeof composite.addBlendPrimitive === 'function') {
        for (const pid of refIds) {
          const prim = shapesMap.get(pid);
          if (prim) {
            composite.addBlendPrimitive(prim);
            logger.debug(`Reconnected primitive ${pid} to composite ${record.id}`);
          } else {
            logger.warn(`Primitive ${pid} not found for composite ${record.id}`);
          }
        }
        // update SDF and visuals
        if (typeof composite.updateCompositeSDF === 'function') {
          composite.updateCompositeSDF();
          createVisual(composite);
        }
      }
  // 5.b: restore SchurComposition dependency graph
  if (record.type === 'schur-composition' && Array.isArray(record.dependencyRefs)) {
    // stateStore.dependencyMap is a Map<schurId, Set<childIds>>
    stateStore._updateDependencies(record.id, record.dependencyRefs);
    logger.debug(
      `Reconnected SchurComposition deps for ${record.id}: [${record.dependencyRefs.join(', ')}]`
    );
  }

    }

    // 6️⃣ Restore global mapping configuration
    if (metaRecord?.value?.mappingConfig) {
      stateStore.updateMappingConfig(metaRecord.value.mappingConfig);
      logger.debug("Restored mapping configuration from metadata");
    }

    // 7️⃣ Final render
    triggerRender();
    logger.info(`Scene '${metaRecord?.value?.sceneName || 'default'}' loaded successfully`);
    return true;

  } catch (error) {
    logger.error(`Failed to load scene: ${error.message}`, error);
    return false;
  }
}

// =============================================================================
// 6. END-OF-SESSION PERSISTENCE & GARBAGE COLLECTION
// =============================================================================

/**
 * autoSaveAndGarbageCollect
 * Designed for end-of-session persistence, this function automatically saves the current scene
 * and then performs garbage collection on stateStore to remove stale or unrendered shapes.
 * It returns true if both operations succeed.
 */
export async function autoSaveAndGarbageCollect() {
  try {
    // Auto-save the current scene.
    const saved = await _legacySaveScene('autosave');
    if (!saved) {
      logger.error("Auto-save failed.");
      return false;
    }
    logger.info("Auto-save completed successfully.");

    // Perform garbage collection using stateStore's method (assumed to exist).
    if (typeof stateStore.runGarbageCollection === 'function') {
      stateStore.runGarbageCollection();
      logger.info("Garbage collection executed successfully.");
    } else {
      logger.warn("stateStore.runGarbageCollection is not implemented.");
    }
    return true;
  } catch (error) {
    logger.error(`Failed in autoSaveAndGarbageCollect: ${error.message}`);
    return false;
  }
}

// =============================================================================
// 7. RESET PERSISTENCE FLAGS FUNCTION
// =============================================================================

/**
 * resetPersistenceFlags
 * Clears the 'persistent' flag on all shapes after saving.
 */
export function resetPersistenceFlags() {
  try {
    let count = 0;
    stateStore.sessionShapes.forEach(shape => {
      if (shape.persistent === true) {
        shape.persistent = false;
        count++;
      }
    });
    logger.info(`Reset persistence flags for ${count} shapes`);
    return true;
  } catch (error) {
    logger.error(`Failed to reset persistence flags: ${error.message}`);
    return false;
  }
}

// =============================================================================
// 8. UI INTEGRATION: DAT.GUI AND STANDALONE BUTTON
// =============================================================================

/**
 * addSaveButtonToGUI
 * Adds a 'Save Current State' button to the dat.GUI interface.
 */
export function addSaveButtonToGUI(gui) {
  const saveFolder = gui.addFolder('Save/Restore');
  const saveController = {
    saveState: async function() {
      const success = await _legacySaveScene('default');
      if (success) {
        alert("Visual state saved successfully!");
      } else {
        alert("Failed to save visual state. Check console for details.");
      }
    }
  };
  saveFolder.add(saveController, 'saveState').name('Save Current State');
  saveFolder.open();
}

/**
 * setupSaveButton
 * Sets up an event listener for a standalone HTML button (if it exists) with id 'saveButton'.
 */
export function setupSaveButton() {
  const saveButton = document.getElementById('saveButton');
  if (saveButton) {
    saveButton.addEventListener('click', async () => {
      const success = await _legacySaveScene('default');
      if (success) {
        alert("Visual state saved successfully!");
      } else {
        alert("Failed to save visual state. Check console for details.");
      }
    });
    logger.info("Save button event listener set up");
  }
}

/**
 * initializeSaveFeature
 * Initializes the save feature by wiring up both the dat.GUI button and the standalone HTML button.
 * This function should be called from index.js after the GUI is initialized.
 */
export function initializeSaveFeature(gui) {
  if (gui) {
    addSaveButtonToGUI(gui);
  }
  setupSaveButton();
  logger.info("Save feature initialized");
}

// =============================================================================
// 9. NODE GRAPH SCENE PERSISTENCE (Phase 7A)
// These replace the shape-based saveScene/loadScene for the node canvas UI.
// NodeCanvas.js calls: saveScene(nodeGraph, name), loadScene(name, nodeGraph)
// =============================================================================

/**
 * Save the current node graph to the 'scenes' IndexedDB table.
 * This is the function imported by NodeCanvas.js.
 * @param {NodeGraph} nodeGraph
 * @param {string}    name
 * @returns {Promise<boolean>}
 */
export async function saveScene(nodeGraph, name = 'autosave', meta = {}) {
  const report = {
    ok: false, name, assetsSaved: 0, assetsAlreadyStored: 0, volumesSaved: 0,
    macrosSaved: 0, macrosAlreadyStored: 0, macrosNotSaved: [],
    missingAssets: [], bytesWritten: 0, elapsedMs: 0, error: null,
  };
  saveScene.lastReport = report;
  const t0 = performance.now();
  try {
    // 1. Frozen parts become plain, storable pieces (or we record why one cannot be stored).
    const frozen = [];
    for (const [nid, node] of nodeGraph.nodes) {
      if (!node._macro) continue;
      let r;
      try { r = node._macro.toRecord(); } catch (e) { r = { ok: false, reason: e.message }; }
      if (!r.ok) { report.macrosNotSaved.push({ nodeId: nid, reason: r.reason }); continue; }
      const keys = await _macroKeys(r.library);
      frozen.push({ nodeId: nid, ...keys, library: r.library, instance: r.instance, data: r.data, deps: _depsOfDefinition(r.library.definition) });
    }
    const macroIds = [...new Set(frozen.map(f => f.id))];

    // 2. Models: the ones nodes use, plus the ones frozen parts declare.
    const ids = [...new Set([..._assetIdsOfGraph(nodeGraph), ...frozen.flatMap(f => f.deps)])];
    const storedAssets = new Set((await db.assets.bulkGet(ids)).filter(Boolean).map(r => r.id));
    const storedMacros = new Set((await db.assets.bulkGet(macroIds)).filter(Boolean).map(r => r.id));
    const storedVolumes = new Map((await db.blobs.bulkGet(ids.map(id => `vol:${id}`))).filter(Boolean).map(r => [r.assetId, r]));
    const assetRecs = [], volumeRecs = [], macroRecs = [], macroBlobs = [];
    for (const id of ids) {
      if (storedAssets.has(id)) {
        report.assetsAlreadyStored++;
      } else {
        const rec = exportAssetRecord(id);
        if (!rec) { report.missingAssets.push(id); continue; }     // neither in memory nor stored: nothing to save
        assetRecs.push(rec);
      }
      const vrec = exportVolumeRecord(id);
      const old = storedVolumes.get(id);
      if (vrec && (!old || old.volume.params.resolutionUsed < vrec.volume.params.resolutionUsed)) volumeRecs.push(vrec);
    }
    for (const mid of macroIds) {
      if (storedMacros.has(mid)) { report.macrosAlreadyStored++; continue; }
      const f = frozen.find(x => x.id === mid);
      macroRecs.push({
        id: mid, kind: 'macro', schema: f.library.schema, definitionId: f.definitionId, definition: f.library.definition,
        materializer: f.library.materializer, options: f.library.options, deps: f.deps, savedAt: Date.now(),
      });
      macroBlobs.push({ key: `macro:${mid}`, assetId: mid, kind: 'macro-grid', data: f.data });
    }

    // 3. Enough room? (Refuse BEFORE writing anything.)
    const bytes = assetRecs.reduce((s, r) => s + r.positions.byteLength + r.indices.byteLength, 0) +
                  volumeRecs.reduce((s, r) => s + r.volume.data.byteLength, 0) +
                  macroBlobs.reduce((s, b) => s + b.data.byteLength, 0);
    const space = await _checkStorage(bytes);
    if (!space.ok) throw new Error(space.message);

    const prev = await db.scenes.get(name);
    const prevIds = (prev && prev.assetIds) || [];
    const prevMacroIds = (prev && prev.macroIds) || [];
    const scene = {
      name, savedAt: Date.now(), format: 3,
      nodeGraph: nodeGraph.serialize(),
      renderMode: meta.renderMode || 'marchingSquares',
      assetIds: ids,                  // the models this scene needs
      macroIds,                       // the frozen parts (library items) this scene needs
      macros: frozen.map(f => ({ nodeId: f.nodeId, macroId: f.id, ...f.instance })),   // which node each belongs to + this copy's check-codes
      macrosNotSaved: report.macrosNotSaved,
    };

    // 4. All or nothing: models, frozen parts, baked data and the scene are written in one transaction.
    await db.transaction('rw', db.assets, db.blobs, db.scenes, async () => {
      if (assetRecs.length || macroRecs.length) await db.assets.bulkPut([...assetRecs.map(r => ({ ...r, savedAt: Date.now() })), ...macroRecs]);
      if (volumeRecs.length || macroBlobs.length) await db.blobs.bulkPut([...volumeRecs, ...macroBlobs]);
      await db.scenes.put(scene);
    });

    // 5. Things this scene used to need but no longer does: remove them if nothing else uses them.
    await pruneUnusedAssets([...prevMacroIds.filter(id => !macroIds.includes(id)), ...prevIds.filter(id => !ids.includes(id))]);

    report.ok = true;
    report.assetsSaved = assetRecs.length;
    report.volumesSaved = volumeRecs.length;
    report.macrosSaved = macroRecs.length;
    report.bytesWritten = bytes;
    report.elapsedMs = performance.now() - t0;
    if (report.macrosNotSaved.length) logger.warn(`saveScene: ${report.macrosNotSaved.length} frozen node(s) were NOT saved as frozen: ${report.macrosNotSaved.map(m => `node ${m.nodeId} (${m.reason})`).join('; ')}. They will load as live.`);
    if (report.missingAssets.length) logger.warn(`saveScene: ${report.missingAssets.length} model(s) used by this scene are not available anywhere and could not be saved.`);
    logger.info(`Scene saved: "${name}" (${report.assetsSaved} new model(s), ${report.volumesSaved} baked data set(s), ${report.macrosSaved} new frozen part(s), ${(bytes / 1048576).toFixed(1)} MB)`);
    return true;
  } catch (e) {
    const quota = e && (e.name === 'QuotaExceededError' || (e.inner && e.inner.name === 'QuotaExceededError'));
    report.error = quota ? 'The browser ran out of storage while saving. Nothing was changed.' : (e && e.message) || String(e);
    report.elapsedMs = performance.now() - t0;
    logger.error(`saveScene failed: ${report.error}`);
    return false;
  }
}

/**
 * Load a named scene from the 'scenes' table into the node graph.
 * This is the function imported by NodeCanvas.js.
 * @param {string}    name
 * @param {NodeGraph} nodeGraph
 * @returns {Promise<boolean>}
 */
/**
 * Migrate legacy per-type position/rotation params (from before the
 * transform overhaul) into each node's transform block.
 *
 * Old saves have posX/posY/posZ/rotation/rotateX../axis living directly in
 * node.params, using an inconsistent naming scheme across node types (see
 * NodeSpec.js history: sphere/box/etc. used posX/Y/Z; triangle/regularPolygon
 * used posX/Y + rotation; cylinder/cone additionally had an axis dropdown;
 * schurBlend had its own posX/Y/rotation/scale meaning something else
 * entirely — see NodeEvaluator.js Phase 1 comments for why that one is NOT
 * migrated the same way).
 *
 * This function is idempotent and safe to run on already-migrated data:
 * if a node's params no longer contain any of the legacy fields (because
 * it was saved after the overhaul), this is a no-op for that node.
 *
 * Axis handling: the old axis dropdown ('X'|'Y'|'Z') is converted to the
 * equivalent rotateX/rotateZ value, since the new cylinder/cone SDF is
 * always Y-axis and orientation is purely a transform.rotate* concern.
 *   axis 'Y' (default) → no rotation needed
 *   axis 'X' → rotateZ = -π/2  (matches old mesh.rotation.z = -π/2 for cone,
 *              and the old cylinder swizzle q=(q.y,q.x,q.z))
 *   axis 'Z' → rotateX = π/2   (matches old mesh.rotation.x = π/2)
 *
 * @param {NodeGraph} nodeGraph  Already deserialized, about to be used.
 */
function _migrateLegacyPositions(nodeGraph) {
  // Per-type: which params.field names used to mean position/rotation,
  // and where they map to in the new transform block.
  const POSITION_LIKE_TYPES = new Set([
    'sphere', 'box', 'cylinder', 'capsule', 'torus', 'cone',
    'circle', 'regularPolygon', 'polytope', 'triangle', 'arc',
  ]);

  let migratedCount = 0;

  nodeGraph.nodes.forEach((node) => {
    // schurBlend/ifsBlend are intentionally excluded — their old
    // posX/posY/rotation/scale params meant something structurally
    // different (pre-blend transform / per-iteration transform), not
    // "where this node sits." They are left as-is; any pre-overhaul
    // schurBlend loaded from an old save will simply lose that specific
    // legacy transform effect, which is an accepted, documented trade-off
    // of this migration (the old behavior is not equivalent to the new
    // per-node transform for a two-input blend node in the general case).
    if (!POSITION_LIKE_TYPES.has(node.type)) return;

    const p = node.params;
    const hasLegacy =
      p.posX !== undefined || p.posY !== undefined || p.posZ !== undefined ||
      p.rotation !== undefined || p.axis !== undefined;
    if (!hasLegacy) return;

    if (!node.transform) node.transform = createIdentityTransformShim();

    if (p.posX !== undefined) { node.transform.posX = p.posX; delete p.posX; }
    if (p.posY !== undefined) { node.transform.posY = p.posY; delete p.posY; }
    if (p.posZ !== undefined) { node.transform.posZ = p.posZ; delete p.posZ; }

    // 'rotation' (used by triangle, regularPolygon, polytope, arc-adjacent
    // types) always meant Z-axis rotation in the old 2D-plane convention.
    if (p.rotation !== undefined) {
      node.transform.rotateZ = p.rotation;
      delete p.rotation;
    }

    // axis dropdown (cylinder, cone only) → equivalent rotation
    if (p.axis !== undefined) {
      if (p.axis === 'X') {
        node.transform.rotateZ = -Math.PI / 2;
      } else if (p.axis === 'Z') {
        node.transform.rotateX = Math.PI / 2;
      }
      // 'Y' needs no rotation — already the default orientation
      delete p.axis;
    }

    migratedCount++;
  });

  if (migratedCount > 0) {
    logger.info(
      `_migrateLegacyPositions: migrated ${migratedCount} node(s) from ` +
      `legacy params-based position to the new transform block.`
    );
  }
}

/**
 * Minimal identity transform shim — duplicated here rather than imported
 * from transform3D.js to keep persistence.js's migration self-contained
 * and avoid a circular import risk between persistence and graph/utils
 * modules. Kept in exact sync with transform3D.createIdentityTransform().
 */
function createIdentityTransformShim() {
  return {
    posX: 0, posY: 0, posZ: 0,
    pivotX: 0, pivotY: 0, pivotZ: 0,
    rotateX: 0, rotateY: 0, rotateZ: 0,
    scale: 1,
  };
}

export async function loadScene(name = 'autosave', nodeGraph) {
  // Handle both call signatures:
  //   Old:  loadScene({ clearVisuals, createVisual, triggerRender })
  //   New:  loadScene(name, nodeGraph)
  if (typeof name === 'object' && name !== null) {
    return _legacyLoadScene(name);
  }

  try {
    const data = await db.scenes.get(name);
    if (!data) {
      logger.warn(`loadScene: no scene named "${name}"`);
      return null;
    }
    // Models and their baked data first, so nodes (and later, frozen Macros) that depend on them find them already loaded.
    const loadReport = await _restoreAssetsForScene(data);
    const macroPrep = await _prepareMacrosForScene(data);   // reads the stored frozen parts (the graph is not touched yet)
    const ok = nodeGraph.deserialize(data.nodeGraph);
    if (ok) {
      data.loadReport = loadReport;
      // Migrate any legacy params-based position data into transform blocks
      // BEFORE anything else (evaluator, UI, mesh rebuild) reads the graph.
      _migrateLegacyPositions(nodeGraph);
      _attachMacrosToGraph(nodeGraph, macroPrep, loadReport);   // frozen parts come back: valid, or stale with the reason

      logger.info(`Scene loaded: "${name}" (saved ${new Date(data.savedAt).toLocaleString()}, renderMode: ${data.renderMode || 'marchingSquares'})`);
      return data;
    }
    return null;
  } catch (e) {
    logger.error(`loadScene failed: ${e.message}`);
    return null;
  }
}

/**
 * List all saved scene names from the 'scenes' table.
 * @returns {Promise<string[]>}
 */
export async function listScenes() {
  try {
    const all = await db.scenes.toArray();
    return all.map(s => s.name);
  } catch (e) {
    logger.error(`listScenes failed: ${e.message}`);
    return [];
  }
}

/**
 * Delete a named scene.
 * @param {string} name
 * @returns {Promise<boolean>}
 */
export async function deleteScene(name) {
  try {
    const old = await db.scenes.get(name);
    await db.scenes.delete(name);
    if (old) await pruneUnusedAssets([...(old.macroIds || []), ...(old.assetIds || [])]);
    logger.info(`Scene deleted: "${name}"`);
    return true;
  } catch (e) {
    logger.error(`deleteScene failed: ${e.message}`);
    return false;
  }
}


export function addLoadButtonToGUI(gui, { clearVisuals, createVisual, triggerRender }) {
  const folder = gui.addFolder('Load');
  folder.add({
    loadState: async () => {
      const ok = await _legacyLoadScene({ clearVisuals, createVisual, triggerRender });
      alert(ok ? "Loaded!" : "Load failed; see console.");
    }
  }, 'loadState').name('Load Saved Scene');
  folder.open();
}

// =============================================================================
// 10. DEV / TEST GLOBAL EXPOSURE
// =============================================================================

// Expose persistence API for browser-console integration tests.
// Safe in webpack dev builds; remove or guard for production if desired.
if (typeof window !== 'undefined') {
  window._persistence = {
    db,
    saveScene,
    loadScene,
    listScenes,
    deleteScene,
    pruneUnusedAssets,
    storageSummary,
    setMacroBridge,
    lastSaveReport: () => saveScene.lastReport,

    // optional legacy access
    _legacyLoadScene,
    _legacySaveScene
  };
}

// =============================================================================
// 11. LIBRARY SUPPORT (models, baked 3D data, frozen parts)
// =============================================================================

let _persistAsked = false;
let _macroBridge = null;
const _mb = (n) => (n / 1048576).toFixed(1);

/** SceneManager tells us how to check a restored frozen part against the live graph. */
export function setMacroBridge(bridge) { _macroBridge = bridge; }

/** Ids of the imported models a graph uses. */
function _assetIdsOfGraph(nodeGraph) {
  const ids = new Set();
  nodeGraph.nodes.forEach((n) => { if (n.type === 'importedGeometry' && n.params && n.params.assetId) ids.add(n.params.assetId); });
  return [...ids];
}

/** Same, for a scene saved by an older version that has no list of its own. */
function _assetIdsFromSerialized(ng) {
  const ids = new Set();
  ((ng && ng.nodes) || []).forEach((n) => { if (n.type === 'importedGeometry' && n.params && n.params.assetId) ids.add(n.params.assetId); });
  return [...ids];
}

/** The models a stored construction declares it needs. */
function _depsOfDefinition(def) {
  const ids = new Set();
  ((def && def.nodes) || []).forEach((n) => { if (n.type === 'importedGeometry' && n.params && n.params.assetId) ids.add(n.params.assetId); });
  return [...ids];
}

async function _sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** A frozen part's library key (what it IS: construction + how it was baked), and the key of its construction alone. */
async function _macroKeys(lib) {
  const id = await _sha256Hex(canonicalStringify({ kind: 'macro', schema: lib.schema, definition: lib.definition, materializer: lib.materializer }));
  const definitionId = await _sha256Hex(canonicalStringify({ kind: 'macro-definition', schema: lib.schema, definition: lib.definition }));
  return { id, definitionId };
}

/** Is there room for this many bytes? Also asks the browser (once) not to throw our data away. */
async function _checkStorage(neededBytes) {
  try {
    if (!_persistAsked && navigator.storage && navigator.storage.persist) { _persistAsked = true; navigator.storage.persist(); }
    if (navigator.storage && navigator.storage.estimate) {
      const { quota, usage } = await navigator.storage.estimate();
      if (quota && usage != null && quota - usage < neededBytes * 1.25) {
        return { ok: false, message: `Not enough browser storage: this save needs about ${_mb(neededBytes)} MB but only ${_mb(Math.max(0, quota - usage))} MB is free. Nothing was changed.` };
      }
    }
  } catch (e) { /* the estimate is best effort */ }
  return { ok: true };
}

/**
 * Removes stored items that nothing uses any more, and returns the removed ids.
 *   a model       is used by scenes that list it, and by frozen parts that declare it
 *   a frozen part is used by scenes that list it
 * Removing a frozen part can free the models it needed, so those are checked again.
 */
export async function pruneUnusedAssets(candidateIds) {
  const removed = [];
  const queue = [...new Set(candidateIds)];
  while (queue.length) {
    const id = queue.shift();
    if (removed.includes(id)) continue;
    const rec = await db.assets.get(id);
    if (!rec) { await db.blobs.where('assetId').equals(id).delete(); continue; }
    const users = rec.kind === 'macro'
      ? await db.scenes.where('macroIds').equals(id).count()
      : (await db.scenes.where('assetIds').equals(id).count()) + (await db.assets.where('deps').equals(id).count());
    if (users > 0) continue;
    await db.transaction('rw', db.assets, db.blobs, async () => {
      await db.assets.delete(id);
      await db.blobs.where('assetId').equals(id).delete();
    });
    removed.push(id);
    if (rec.kind === 'macro' && Array.isArray(rec.deps)) rec.deps.forEach(d => queue.push(d));
  }
  return removed;
}

/** A small summary of what the library holds (reads only the keys, never the big arrays). */
export async function storageSummary() {
  const out = {
    scenes: await db.scenes.count(), assets: await db.assets.count(), volumes: await db.blobs.count(),
    macros: await db.assets.where('kind').equals('macro').count(),
    assetIds: await db.assets.toCollection().primaryKeys(), usageMB: null, quotaMB: null,
  };
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const e = await navigator.storage.estimate();
      out.usageMB = +(e.usage / 1048576).toFixed(1); out.quotaMB = +(e.quota / 1048576).toFixed(0);
    }
  } catch (e) { /* ignore */ }
  return out;
}

/** Loads every model (and baked data) a scene needs into memory. Never throws for a missing model: it reports it. */
async function _restoreAssetsForScene(data) {
  const t0 = performance.now();
  const ids = Array.isArray(data.assetIds) ? data.assetIds : _assetIdsFromSerialized(data.nodeGraph);
  const dropped = (data.macrosNotSaved || []).map(x => (x && typeof x === 'object' ? x : { nodeId: x, reason: 'not saved by an older version' }));
  const report = { assetsRestored: 0, assetsAlreadyLoaded: 0, volumesRestored: 0, missingAssets: [], macrosDropped: dropped, elapsedMs: 0 };
  for (const id of ids) {
    if (getImportedAsset(id)) {
      report.assetsAlreadyLoaded++;
    } else {
      const rec = await db.assets.get(id);
      if (!rec) { report.missingAssets.push(id); continue; }
      try { importAssetRecord(rec); report.assetsRestored++; }
      catch (e) { logger.error(`loadScene: stored model ${String(id).slice(0, 12)}... could not be restored: ${e.message}`); report.missingAssets.push(id); continue; }
    }
    if (!getImportedAssetVolume(id)) {
      const vrec = await db.blobs.get(`vol:${id}`);
      if (vrec && importVolumeRecord(vrec)) report.volumesRestored++;
    }
  }
  if (report.macrosDropped.length) logger.warn(`loadScene: ${report.macrosDropped.length} node(s) were frozen when this scene was saved but the freeze could not be stored: ${report.macrosDropped.map(d => `node ${d.nodeId} (${d.reason})`).join('; ')}. They are live again.`);
  if (report.missingAssets.length) logger.warn(`loadScene: ${report.missingAssets.length} model(s) this scene needs are missing; they will show as empty space.`);
  report.elapsedMs = performance.now() - t0;
  return report;
}

/** Reads the stored frozen parts a scene needs and checks that they are intact. Does not touch the graph. */
async function _prepareMacrosForScene(data) {
  const entries = Array.isArray(data.macros) ? data.macros : [];
  const recs = new Map(), blobs = new Map();
  for (const mid of [...new Set(entries.map(e => e.macroId))]) {
    recs.set(mid, await db.assets.get(mid));
    blobs.set(mid, await db.blobs.get(`macro:${mid}`));
  }
  const prepared = [];
  for (const entry of entries) {
    const rec = recs.get(entry.macroId), blob = blobs.get(entry.macroId);
    let problem = null;
    if (!rec || rec.kind !== 'macro') problem = 'the stored frozen part is missing from the library';
    else if (!blob || !blob.data) problem = 'its stored baked numbers are missing';
    else {
      const keys = await _macroKeys(rec);
      const spec = rec.materializer;
      if (keys.id !== rec.id) problem = 'the stored frozen part does not match its fingerprint (damaged)';
      else if (!spec || spec.kind !== 'grid' || blob.data.length !== Math.pow(spec.resolution + 1, 3)) problem = 'its stored baked numbers have the wrong size (damaged)';
    }
    prepared.push({ entry, rec, blob, problem });
  }
  return prepared;
}

/** Puts the frozen parts back on their nodes and checks each against the live graph: valid, or stale with the reason. */
function _attachMacrosToGraph(nodeGraph, prepared, report) {
  report.macrosRestored = 0; report.macrosValid = 0; report.macrosStale = []; report.macrosUnavailable = [];
  const ctx = _macroBridge ? _macroBridge.getContext(nodeGraph) : null;
  for (const { entry, rec, blob, problem } of prepared) {
    const node = nodeGraph.nodes.get(entry.nodeId);
    if (!node) { report.macrosUnavailable.push({ nodeId: entry.nodeId, reason: 'the node it belonged to no longer exists' }); continue; }
    if (problem) { report.macrosUnavailable.push({ nodeId: entry.nodeId, reason: problem }); continue; }
    try {
      const macro = Macro.fromRecord(entry.nodeId, rec, entry, blob.data);
      node._macro = macro;
      report.macrosRestored++;
      const st = ctx ? macro.status(ctx) : { status: 'stale', reasons: ['no live graph to check it against'] };
      node._macroStatus = st;
      if (st.status === 'valid') report.macrosValid++;
      else report.macrosStale.push({ nodeId: entry.nodeId, reasons: st.reasons });
    } catch (e) {
      report.macrosUnavailable.push({ nodeId: entry.nodeId, reason: e.message });
    }
  }
  if (report.macrosStale.length) logger.warn(`loadScene: ${report.macrosStale.length} frozen part(s) are STALE and answer live until re-baked: ${report.macrosStale.map(s => `node ${s.nodeId} (${s.reasons.join(', ')})`).join('; ')}`);
  if (report.macrosUnavailable.length) logger.warn(`loadScene: ${report.macrosUnavailable.length} frozen part(s) could not be restored: ${report.macrosUnavailable.map(s => `node ${s.nodeId} (${s.reason})`).join('; ')}`);
}