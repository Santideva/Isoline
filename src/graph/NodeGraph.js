// src/graph/NodeGraph.js
import { NODE_TYPES } from './NodeSpec.js';
import { nextId, advanceIdCounter } from '../utils/idGenerator.js';
import { createIdentityTransform } from '../utils/transform3D.js';
import { createEmptyMask } from '../utils/surfaceMask.js';

/**
 * Whole-graph cycle validation via a static 3-color (unvisited/visiting/
 * visited) DFS — the correct shape for validating an ENTIRE edge set built
 * at once (as opposed to NodeGraph._wouldCreateCycle's incremental
 * reachability check, which is right for one proposed edge against an
 * already-acyclic graph, but the wrong tool for bulk validation). Used by
 * both deserialize() and deserialise() below, since addEdge's own
 * cycle check is bypassed entirely by both load paths — they build
 * `edges` directly from saved data.
 *
 * Throws with the specific node id and path where the cycle was found,
 * rather than letting a corrupted/hand-edited save silently load and
 * stack-overflow the first time NodeEvaluator tries to render it.
 *
 * Assumes graph depth stays within JS's default recursion limit — true
 * for any graph realistically authored through the node canvas UI; not
 * hardened against a save file engineered specifically to be a very deep
 * (but acyclic) linear chain.
 */
function _assertAcyclic(nodesMap, edgesIterable) {
  const state = new Map(); // nodeId -> 'visiting' | 'visited'
  const adjacency = new Map(); // nodeId -> [toNode, ...]
  edgesIterable.forEach(e => {
    if (!adjacency.has(e.fromNode)) adjacency.set(e.fromNode, []);
    adjacency.get(e.fromNode).push(e.toNode);
  });

  const visit = (nodeId, path) => {
    const s = state.get(nodeId);
    if (s === 'visited') return;
    if (s === 'visiting') {
      throw new Error(
        `NodeGraph: cycle detected at node ${nodeId} (path: ${[...path, nodeId].join(' -> ')}). ` +
        `This graph cannot be loaded safely — likely a corrupted or hand-edited save file whose edge ` +
        `set bypassed addEdge's cycle check, since that check only runs for interactively-added edges.`
      );
    }
    state.set(nodeId, 'visiting');
    (adjacency.get(nodeId) || []).forEach(next => visit(next, [...path, nodeId]));
    state.set(nodeId, 'visited');
  };

  nodesMap.forEach((_, id) => visit(id, []));
}

/**
 * NodeGraph is the ground-truth data model for the entire scene.
 *
 * It stores:
 *  - nodes: Map<nodeId, NodeInstance>
 *  - edges: Map<edgeId, EdgeInstance>
 *
 * It does NOT evaluate SDFs. That is the NodeEvaluator's job.
 * It does NOT hold Three.js objects. That is SceneManager's job.
 *
 * A NodeInstance is:
 * {
 *   id:     number          — unique, from nextId()
 *   type:   string          — key into NODE_TYPES
 *   params: Object          — current parameter values {name: value}
 *   uiPos:  {x, y}          — canvas position for the node graph UI
 * }
 *
 * An EdgeInstance is:
 * {
 *   id:       number
 *   fromNode: number        — source node id
 *   fromPort: string        — source port name
 *   toNode:   number        — target node id
 *   toPort:   string        — target port name
 * }
 */
export class NodeGraph {
  constructor() {
    this.nodes = new Map();   // nodeId → NodeInstance
    this.edges = new Map();   // edgeId → EdgeInstance

    // Derived lookup: for each node+port, which edge connects to it?
    // Rebuilt on every mutation.
    this._incomingEdge  = new Map();  // `${nodeId}:${portName}` → edgeId  (last only — single-input ports)
    this._incomingEdges = new Map();  // `${nodeId}:${portName}` → edgeId[] (all — multi-input ports)
    this._outgoingEdges = new Map();  // `${nodeId}:${portName}` → edgeId[]

    // Callbacks — fired on any mutation
    this._listeners = [];
  }

  // ── Node operations ───────────────────────────────────────────────────────

  /**
   * @param {string} type
   * @param {object} [params]
   * @param {object} [uiPos]
   * @param {number|null} [forceId]
   * @param {object|null} [transform]  Optional initial transform (posX/Y/Z,
   *   pivotX/Y/Z, rotateX/Y/Z, scale). Defaults to identity. Every node gets
   *   a transform regardless of type — it is not part of NodeSpec params.
   */
  addNode(type, params = {}, uiPos = { x: 0, y: 0 }, forceId = null, transform = null, mask = null, regions = null) {
    const spec = NODE_TYPES[type];
    if (!spec) throw new Error(`Unknown node type: ${type}`);

    const defaultParams = {};
    spec.params.forEach(p => { defaultParams[p.name] = p.default; });

    const node = {
      id:        forceId !== null ? forceId : nextId(),
      type,
      params:    { ...defaultParams, ...params },
      uiPos:     { ...uiPos },
      transform: { ...createIdentityTransform(), ...(transform || {}) },
      // Universal painted-surface-region block — every node gets one,
      // parallel to `transform`. Empty/unpainted by default and costs
      // nothing until the user actually paints on this node (see
      // surfaceMask.js and NodeCard.js's "Surface Region" section). New
      // trailing optional param — every existing addNode() call site
      // (4-arg form) is unaffected; it simply gets a fresh empty mask.
      mask:      { ...createEmptyMask(), ...(mask || {}) },
      // ADDITIONAL named regions on this host, alongside (not replacing)
      // `mask` above — see addRegion() below. Empty by default; a host
      // with no additional regions behaves identically to before this
      // was added. Each entry has the same shape as `mask` plus {id,
      // label}. Consumed today only by embedNode's optional `regionId`
      // param (NodeSpec.js) — a decoration can target one specific named
      // region on its host instead of the host's single default mask.
      regions:   Array.isArray(regions) ? regions.map(r => ({ ...createEmptyMask(), ...r })) : [],
    };

    this.nodes.set(node.id, node);
    this._notify('nodeAdded', node);
    return node;
  }

  /**
   * Add a new named region to a node, alongside its existing `mask`.
   * Region ids are local to the node and start at 1, computed fresh from
   * the current max each call — no separate counter field to keep in
   * sync, and this stays correct after deserialize (which may restore
   * regions with arbitrary existing ids) with zero extra bookkeeping.
   * @returns {object|null} the new region, or null if nodeId doesn't exist.
   */
  addRegion(nodeId, label = null) {
    const node = this.nodes.get(nodeId);
    if (!node) return null;
    if (!Array.isArray(node.regions)) node.regions = [];
    const maxExistingId = node.regions.reduce((m, r) => Math.max(m, r.id || 0), 0);
    const id = maxExistingId + 1;
    const region = { id, label: label ?? `Region ${id}`, ...createEmptyMask() };
    node.regions.push(region);
    this._notify('regionAdded', { nodeId, regionId: id });
    return region;
  }

  /** Remove a named region. Returns false if the node or region id doesn't exist. */
  removeRegion(nodeId, regionId) {
    const node = this.nodes.get(nodeId);
    if (!node || !Array.isArray(node.regions)) return false;
    const idx = node.regions.findIndex(r => r.id === regionId);
    if (idx === -1) return false;
    node.regions.splice(idx, 1);
    this._notify('regionRemoved', { nodeId, regionId });
    return true;
  }

  /** Update one field of a named region — mirrors updateNodeMask's shape. */
  updateRegionField(nodeId, regionId, field, value) {
    const node = this.nodes.get(nodeId);
    const region = node?.regions?.find(r => r.id === regionId);
    if (!region) return false;
    region[field] = value;
    this._notify('regionChanged', { nodeId, regionId, field, value });
    return true;
  }

  /** Look up a specific named region on a node, or null if it doesn't exist. */
  getRegion(nodeId, regionId) {
    const node = this.nodes.get(nodeId);
    return node?.regions?.find(r => r.id === regionId) ?? null;
  }

  removeNode(nodeId) {
    if (!this.nodes.has(nodeId)) return false;

    // Remove all edges connected to this node
    const edgesToRemove = [];
    this.edges.forEach((edge, edgeId) => {
      if (edge.fromNode === nodeId || edge.toNode === nodeId) {
        edgesToRemove.push(edgeId);
      }
    });
    edgesToRemove.forEach(id => this._removeEdgeInternal(id));

    this.nodes.delete(nodeId);
    this._notify('nodeRemoved', { nodeId });
    return true;
  }

  updateNodeParam(nodeId, paramName, value) {
    const node = this.nodes.get(nodeId);
    if (!node) return false;
    node.params[paramName] = value;
    this._notify('paramChanged', { nodeId, paramName, value });
    return true;
  }

  /**
   * Update a single field of a node's transform block.
   * @param {number} nodeId
   * @param {string} field  One of: posX,posY,posZ, pivotX,pivotY,pivotZ,
   *                        rotateX,rotateY,rotateZ, scale
   * @param {number} value
   */
  updateNodeTransform(nodeId, field, value) {
    const node = this.nodes.get(nodeId);
    if (!node) return false;
    if (!node.transform) node.transform = createIdentityTransform();
    node.transform[field] = value;
    this._notify('transformChanged', { nodeId, field, value });
    return true;
  }

  /**
   * Update a single field of a node's mask block (falloffRadius, mode,
   * enabled, samples — a wholesale replacement after a bake step is the
   * common case for 'samples'), mirroring updateNodeTransform exactly.
   * @param {number} nodeId
   * @param {string} field  Any key of the mask object: 'samples', 'mode',
   *   'enabled', 'falloffRadius', 'normalThreshold', 'curvatureThreshold'.
   * @param {*} value
   */
  updateNodeMask(nodeId, field, value) {
    const node = this.nodes.get(nodeId);
    if (!node) return false;
    if (!node.mask) node.mask = createEmptyMask();
    node.mask[field] = value;
    this._notify('maskChanged', { nodeId, field, value });
    return true;
  }

  updateNodePosition(nodeId, x, y) {
    const node = this.nodes.get(nodeId);
    if (!node) return false;
    node.uiPos = { x, y };
    return true;
  }

  // ── Edge operations ───────────────────────────────────────────────────────

  addEdge(fromNode, fromPort, toNode, toPort) {
    // Validate both nodes exist
    const from = this.nodes.get(fromNode);
    const to   = this.nodes.get(toNode);
    if (!from || !to) throw new Error(`Node not found`);

    // Validate port types match
    const fromSpec = NODE_TYPES[from.type];
    const toSpec   = NODE_TYPES[to.type];
    const fromPortSpec = fromSpec.ports.find(p => p.name === fromPort);
    const toPortSpec   = toSpec.ports.find(p => p.name === toPort);

    if (!fromPortSpec || !toPortSpec) {
      throw new Error(`Port not found: ${fromPort} or ${toPort}`);
    }
    if (fromPortSpec.type !== toPortSpec.type) {
      throw new Error(`Port type mismatch: ${fromPortSpec.type} → ${toPortSpec.type}`);
    }
    if (fromPortSpec.dir !== 'out' || toPortSpec.dir !== 'in') {
      throw new Error(`Edge must go from OUT port to IN port`);
    }

    // Single-input ports replace existing edge.
    // Multi-input ports keep all incoming edges.
    const isMulti = toPortSpec?.multi === true;

    if (!isMulti) {
      const inKey = `${toNode}:${toPort}`;
      const existingEdgeId = this._incomingEdge.get(inKey);
      if (existingEdgeId !== undefined) {
        this._removeEdgeInternal(existingEdgeId);
      }
    }

    // Cycle check before adding
    if (this._wouldCreateCycle(fromNode, toNode)) {
      throw new Error(`Adding this edge would create a cycle`);
    }

    const edge = {
      id:       nextId(),
      fromNode, fromPort,
      toNode,   toPort,
    };

    this.edges.set(edge.id, edge);
    this._rebuildLookups();
    this._notify('edgeAdded', edge);
    return edge;
  }

  removeEdge(edgeId) {
    if (!this.edges.has(edgeId)) return false;
    this._removeEdgeInternal(edgeId);
    this._notify('edgeRemoved', { edgeId });
    return true;
  }

  /**
   * Clear all graph contents in place.
   * Keeps the same NodeGraph object alive so existing references and UI
   * subscriptions remain valid.
   */
  clear() {
    this.nodes.clear();
    this.edges.clear();
    this._incomingEdge.clear();
    this._incomingEdges.clear();
    this._outgoingEdges.clear();

    // Keep _listeners intact on purpose.
    // If you later add graph-level caches or counters, reset them here.
    this._notify('cleared');
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  getIncomingEdge(nodeId, portName) {
    const edgeId = this._incomingEdge.get(`${nodeId}:${portName}`);
    return edgeId !== undefined ? this.edges.get(edgeId) : null;
  }

  getOutgoingEdges(nodeId, portName) {
    const edgeIds = this._outgoingEdges.get(`${nodeId}:${portName}`) || [];
    return edgeIds.map(id => this.edges.get(id)).filter(Boolean);
  }

  /**
   * Get ALL edges incoming to a port (for multi: true ports).
   * Returns an empty array for unconnected ports.
   */
  getAllIncomingEdges(nodeId, portName) {
    const edgeIds = this._incomingEdges.get(`${nodeId}:${portName}`) || [];
    return edgeIds.map(id => this.edges.get(id)).filter(Boolean);
  }

  // Returns nodes in topological order (sources first).
  // Throws if a cycle is detected (should not happen if addEdge validates).
  topologicalOrder() {
    const visited  = new Set();
    const order    = [];
    const visiting = new Set();

    const visit = (nodeId) => {
      if (visiting.has(nodeId)) throw new Error(`Cycle detected at node ${nodeId}`);
      if (visited.has(nodeId))  return;
      visiting.add(nodeId);

      // Visit all nodes that this node depends on (incoming edges)
      this.edges.forEach(edge => {
        if (edge.toNode === nodeId) visit(edge.fromNode);
      });

      visiting.delete(nodeId);
      visited.add(nodeId);
      order.push(nodeId);
    };

    this.nodes.forEach((_, id) => visit(id));
    return order;
  }

  // ── Serialisation ─────────────────────────────────────────────────────────

  serialise() {
    return {
      nodes: Array.from(this.nodes.values()),
      edges: Array.from(this.edges.values()),
    };
  }

  static deserialise(data) {
    const graph = new NodeGraph();
    data.nodes.forEach(n => {
      // Migration: old serialised nodes may not have a transform block.
      if (!n.transform) n.transform = createIdentityTransform();
      // Migration: old serialised nodes may not have a mask block.
      if (!n.mask) n.mask = createEmptyMask();
      graph.nodes.set(n.id, n);
    });
    data.edges.forEach(e => graph.edges.set(e.id, e));
    // Validate BEFORE _rebuildLookups() — see _assertAcyclic's header for
    // why addEdge's own cycle check never sees this edge set at all.
    _assertAcyclic(graph.nodes, graph.edges);
    graph._rebuildLookups();
    return graph;
  }

  // ── Change listeners ──────────────────────────────────────────────────────

  onChange(fn) {
    this._listeners.push(fn);
    return () => { this._listeners = this._listeners.filter(l => l !== fn); };
  }

    /**
   * Serialize the graph to a plain JSON-compatible object.
   * Captures all nodes (with params and uiPos) and all edges.
   */
  serialize() {
    const nodes = [];
    this.nodes.forEach((node, id) => {
      nodes.push({
        id,
        type:      node.type,
        params:    { ...node.params },
        uiPos:     { ...node.uiPos },
        transform: { ...(node.transform || createIdentityTransform()) },
        // Mask samples can be meaningful data for a long, detailed stroke
        // (up to MAX_MASK_SAMPLES entries, each a handful of floats) —
        // still trivial next to typical scene JSON, and painted regions
        // are exactly the kind of work Save/Export must preserve.
        mask:      { ...(node.mask || createEmptyMask()), samples: [...(node.mask?.samples || [])] },
        // Additional named regions (Step 5) — same samples-array-copy
        // treatment as `mask` above, applied per region.
        regions:   (node.regions || []).map(r => ({ ...r, samples: [...(r.samples || [])] })),
      });
    });

    const edges = [];
    this.edges.forEach((edge, id) => {
      edges.push({
        id,
        fromNode: edge.fromNode,
        fromPort: edge.fromPort,
        toNode:   edge.toNode,
        toPort:   edge.toPort
      });
    });

    return { version: 1, nodes, edges };
  }

  /**
   * Restore graph state from a serialized object.
   * Clears existing state first.
   * @param {object} data  Output of serialize()
   */
  deserialize(data) {
    if (!data || data.version !== 1) {
      console.warn('NodeGraph.deserialize: unknown format');
      return false;
    }

    // Clear existing state
    this.nodes.clear();
    this.edges.clear();
    this._nextEdgeId = 1;

    // Restore nodes — preserve original IDs
    for (const n of data.nodes) {
      this.nodes.set(n.id, {
        id:        n.id,
        type:      n.type,
        params:    { ...n.params },
        uiPos:     { ...n.uiPos },
        // Migration: scenes saved before the transform overhaul have no
        // transform block. Default to identity so old saves load correctly
        // (their position/rotation was stored in params under the old
        // scheme and is intentionally NOT auto-migrated into transform —
        // see the persistence.js migration shim in Phase 4 for that).
        transform: n.transform ? { ...n.transform } : createIdentityTransform(),
        // Migration: scenes saved before the surface-paint feature have no
        // mask block. Default to empty (unpainted) — identical rendering
        // to before this feature existed.
        mask:      n.mask ? { ...createEmptyMask(), ...n.mask } : createEmptyMask(),
        // Migration: scenes saved before Step 5 have no regions array —
        // default to empty, identical to every node before this existed.
        regions:   Array.isArray(n.regions) ? n.regions.map(r => ({ ...createEmptyMask(), ...r })) : [],
      });
    }

    // Restore edges
    let maxId = 0;
    for (const e of data.edges) {
      this.edges.set(e.id, {
        id:       e.id,
        fromNode: e.fromNode,
        fromPort: e.fromPort,
        toNode:   e.toNode,
        toPort:   e.toPort
      });
      if (typeof e.id === 'number' && e.id > maxId) maxId = e.id;
    }

    // Advance nodes max ID check
    for (const n of data.nodes) {
      if (typeof n.id === 'number' && n.id > maxId) maxId = n.id;
    }

    // Advance the global ID counter past all restored IDs to prevent collisions
    advanceIdCounter(maxId);

    // Validate BEFORE _rebuildLookups()/_notify — see _assertAcyclic's
    // header for why addEdge's own cycle check never sees this edge set.
    // Matches this method's existing graceful-failure convention (the
    // bad-format branch above): log and return false rather than throw,
    // but ALSO clear the just-populated nodes/edges first — leaving a
    // known-cyclic graph loaded while merely reporting failure would be
    // worse than the bad-format case, since callers checking the return
    // value late (or not at all) would otherwise inherit a broken graph.
    try {
      _assertAcyclic(this.nodes, this.edges);
    } catch (e) {
      console.error(`NodeGraph.deserialize: ${e.message}`);
      this.nodes.clear();
      this.edges.clear();
      return false;
    }

    this._rebuildLookups();
    this._notify('deserialized');
    return true;
  }

  // ── Private ───────────────────────────────────────────────────────────────

  _removeEdgeInternal(edgeId) {
    this.edges.delete(edgeId);
    this._rebuildLookups();
  }

  _rebuildLookups() {
    this._incomingEdge.clear();
    this._incomingEdges.clear();
    this._outgoingEdges.clear();
    this.edges.forEach((edge, edgeId) => {
      // Single-value map (last write wins) — used for single-input ports
      this._incomingEdge.set(`${edge.toNode}:${edge.toPort}`, edgeId);

      // Multi-value map — used for multi-input ports and direct iteration
      const inKey = `${edge.toNode}:${edge.toPort}`;
      if (!this._incomingEdges.has(inKey)) this._incomingEdges.set(inKey, []);
      this._incomingEdges.get(inKey).push(edgeId);

      const outKey = `${edge.fromNode}:${edge.fromPort}`;
      if (!this._outgoingEdges.has(outKey)) this._outgoingEdges.set(outKey, []);
      this._outgoingEdges.get(outKey).push(edgeId);
    });
  }

  _wouldCreateCycle(fromNode, toNode) {
    // DFS from toNode — if we can reach fromNode, adding this edge creates a cycle
    const visited = new Set();
    const stack   = [toNode];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === fromNode) return true;
      if (visited.has(current))  continue;
      visited.add(current);
      this.edges.forEach(edge => {
        if (edge.fromNode === current) stack.push(edge.toNode);
      });
    }
    return false;
  }

  _notify(event, data) {
    this._listeners.forEach(fn => fn(event, data));
  }
}