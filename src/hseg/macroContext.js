// src/hseg/macroContext.js
//
// Supplies Macro with everything graph-specific, so Macro.js itself stays
// geometry-agnostic. All identity here is derived from graph data; no live
// caches participate (IR is always built with a PRIVATE evaluator).

import { normalize, analyzeDifferential } from './HSEGCompiler.js';
import { createGeometryNode } from './GeometryNode.js';
import { fingerprint as hashValue } from '../utils/fingerprint.js';
import { getImportedAsset } from '../import/ImportGeometry.js';

const _detach = (v) => {
  if (typeof v === 'function') return null;
  if (Array.isArray(v)) return v.map(_detach);
  if (v && typeof v === 'object') {
    const o = {};
    Object.keys(v).forEach(k => { o[k] = _detach(v[k]); });
    return o;
  }
  return v;
};

/**
 * @param {NodeGraph} graph
 * @param {() => NodeEvaluator} makeEvaluator  returns a FRESH evaluator over `graph`
 */
export function createMacroContext(graph, makeEvaluator) {
  // Transitive state hash of a node and everything upstream of it. uiPos is
  // excluded on purpose (a layout change must not invalidate a Macro). Input
  // order within one port is preserved: for multi-ports (guestSdf) it is
  // semantic (guestConfigs[i]). Across ports, order is normalized.
  // NOTE: 32-bit FNV hash (see utils/fingerprint.js) — a missed change has
  // probability ~2^-32 per comparison. Swap in canonicalStringify here if you
  // ever need exactness.
  function nodeState(id, memo = new Map(), stack = new Set()) {
    if (memo.has(id)) return memo.get(id);
    const node = graph.nodes.get(id);
    if (!node) throw new Error(`unresolved dependency: node ${id} does not exist`);
    // An imported mesh is an external dependency: if it is not loaded, the Macro must say so, never look valid.
    if (node.type === 'importedGeometry' && !getImportedAsset(node.params.assetId)) {
      throw new Error(`unresolved dependency: imported mesh ${String(node.params.assetId).slice(0, 12)}... (node ${id}) is not loaded`);
    }
    if (stack.has(id)) throw new Error(`cycle detected at node ${id}`);
    stack.add(id);
    const inputs = [];
    graph.edges.forEach(e => {
      if (e.toNode === id) inputs.push([e.toPort, e.fromPort, nodeState(e.fromNode, memo, stack)]);
    });
    inputs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); // stable: keeps order within a port
    stack.delete(id);
    const h = hashValue({
      type: node.type, params: node.params, transform: node.transform,
      mask: node.mask, regions: node.regions, inputs,
    });
    memo.set(id, h);
    return h;
  }

  function animatedNodes(rootId) {
    const seen = new Set(), found = [];
    const visit = (id) => {
      if (seen.has(id)) return;
      seen.add(id);
      const n = graph.nodes.get(id);
      if (!n) return;
      if (n.params?.animated === 'yes' || n.type === 'timeNode' || n.type === 'oscillatorNode') found.push(id);
      graph.edges.forEach(e => { if (e.toNode === id) visit(e.fromNode); });
    };
    visit(rootId);
    return found;
  }

  return {
    shellState: (nodeId) => nodeState(nodeId),

    /**
     * The construction below `rootId` written out as plain data: every node it depends on (type, settings, transform, paint,
     * regions) plus how they are wired, with NO node numbers and no layout. Nodes are listed so that each one only refers to
     * earlier ones (by position in the list), in a fixed order, so the same construction always gives the same text.
     * A stored Macro is identified by THIS (the short codes above are only for "did it change?").
     */
    canonicalDefinition(rootId) {
      const list = [], position = new Map(), active = new Set();
      const visit = (id) => {
        if (position.has(id)) return position.get(id);
        const node = graph.nodes.get(id);
        if (!node) throw new Error(`unresolved dependency: node ${id} does not exist`);
        if (active.has(id)) throw new Error(`cycle detected at node ${id}`);
        active.add(id);
        const incoming = [];
        graph.edges.forEach(e => { if (e.toNode === id) incoming.push(e); });
        incoming.sort((a, b) => (a.toPort < b.toPort ? -1 : a.toPort > b.toPort ? 1 : 0));   // stable: order within one port is kept
        const inputs = incoming.map(e => [e.toPort, e.fromPort, visit(e.fromNode)]);
        active.delete(id);
        list.push({
          type: node.type, params: _detach(node.params), transform: _detach(node.transform),
          mask: _detach(node.mask), regions: _detach(node.regions), inputs,
        });
        position.set(id, list.length - 1);
        return list.length - 1;
      };
      const root = visit(rootId);
      return { schema: 1, root, nodes: list };
    },
    animatedNodes,

    /** Build normalized+analyzed IR plus the full evaluable SDF, from a private evaluator. */
    buildIR(nodeId) {
      const node = graph.nodes.get(nodeId);
      if (!node) throw new Error(`unresolved dependency: node ${nodeId} does not exist`);
      const ev = makeEvaluator();
      // _evaluateNode (not evaluate) so the HSEG tree is not hidden behind the
      // node-transform wrapper; the node's own transform/mapper are captured by
      // the shell state instead.
      const raw = ev._evaluateNode(node);
      const rawFn = raw && (raw.result || raw.sdf);
      if (typeof rawFn !== 'function') {
        throw new Error(`node ${nodeId} (${node.type}) does not produce an SDF, so it cannot be frozen`);
      }
      const root = rawFn._hsegTree ?? createGeometryNode({
        geometry: rawFn,
        semantic: { geometry: { kind: `node:${node.type}`, parameters: _detach(node.params) } },
      });
      const ir = analyzeDifferential(normalize(root));
      const full = ev.evaluate(nodeId);
      return { ir, sdf: full.result || full.sdf };
    },

    /** Resolves HSEG-declared external dependencies. Unresolvable => throws (never omitted). */
    resolveExternalState(dep) {
      if (dep.kind === 'opaqueFunction') return undefined; // falls back to session-only id
      if (dep.kind === 'upstreamNode') {
        const id = dep.source?.hostNodeId;
        if (id == null) throw new Error(`unresolved upstreamNode dependency at ${dep.path} (no hostNodeId)`);
        return { upstream: nodeState(id) };
      }
      if (dep.kind === 'surfaceRegion') {
        const id = dep.source?.hostNodeId;
        if (id == null) throw new Error(`unresolved surfaceRegion dependency at ${dep.path} (no hostNodeId)`);
        const regionId = dep.source.regionId ?? 0;
        const host = graph.nodes.get(id);
        if (!host) throw new Error(`unresolved dependency: host node ${id} does not exist`);
        if (regionId > 0 && !host.regions?.some(r => r.id === regionId)) {
          throw new Error(`unresolved dependency: region ${regionId} does not exist on node ${id}`);
        }
        return { host: nodeState(id), regionId }; // host state already covers mask + regions
      }
      throw new Error(`unknown dependency kind '${dep.kind}' at ${dep.path}`);
    },
  };
}