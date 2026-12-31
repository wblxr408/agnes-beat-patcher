'use strict';

/**
 * Deterministic Blast-Radius Analyzer:
 * Builds bidirectional adjacency indexes (anchorToNodes, demoToAssets, assetToDemos),
 * executes deterministic BFS with a visited Set for order-independent multi-hop propagation,
 * and accumulates per-node impact triggers in Sets.
 */
function computeBlastRadius(graph, changedRefs = [], { demoToAssets = {}, alwaysCheckHeaderOnHeroAsset = true } = {}) {
  // Build bidirectional adjacency indexes
  const anchorToNodes = new Map();
  for (const [refId, nodeIds] of Object.entries(graph.reverseDeps || {})) {
    anchorToNodes.set(refId, Array.isArray(nodeIds) ? nodeIds : [...nodeIds]);
  }

  const demoToAssetsIndex = new Map();
  const assetToDemosIndex = new Map();
  for (const [demoId, rawAssets] of Object.entries(demoToAssets || {})) {
    const assets = Array.isArray(rawAssets) ? rawAssets : [];
    let assetSet = demoToAssetsIndex.get(demoId);
    if (!assetSet) {
      assetSet = new Set();
      demoToAssetsIndex.set(demoId, assetSet);
    }
    for (const assetId of assets) {
      assetSet.add(assetId);
      let demoSet = assetToDemosIndex.get(assetId);
      if (!demoSet) {
        demoSet = new Set();
        assetToDemosIndex.set(assetId, demoSet);
      }
      demoSet.add(demoId);
    }
  }

  // Deterministic BFS over demo <-> asset bipartite graph (order-independent)
  const visited = new Set();
  const queue = [];
  const initialSeeds = [...new Set(changedRefs)].sort();
  for (const ref of initialSeeds) {
    visited.add(ref);
    queue.push(ref);
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    const neighbors = [];
    const linkedAssets = demoToAssetsIndex.get(current);
    if (linkedAssets) {
      for (const a of linkedAssets) neighbors.push(a);
    }
    const linkedDemos = assetToDemosIndex.get(current);
    if (linkedDemos) {
      for (const d of linkedDemos) neighbors.push(d);
    }
    neighbors.sort();
    for (const next of neighbors) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  const impactedSet = new Set();
  const reasonsByNode = new Map();
  const addImpact = (nodeId, ref) => {
    impactedSet.add(nodeId);
    let reasonSet = reasonsByNode.get(nodeId);
    if (!reasonSet) {
      reasonSet = new Set();
      reasonsByNode.set(nodeId, reasonSet);
    }
    reasonSet.add(ref);
  };

  for (const ref of visited) {
    const hitNodes = anchorToNodes.get(ref);
    if (!hitNodes) continue;
    for (const nid of hitNodes) addImpact(nid, ref);
  }

  // If a hero ASSET or core FACT changed, flag COVER and TITLEs for consistency check (preventing 图文打架)
  let touchesVisualOrCore = false;
  for (const r of visited) {
    if (r.startsWith('ASSET-') || r === 'FACT-01' || r === 'FACT-02') {
      touchesVisualOrCore = true;
      break;
    }
  }

  if (alwaysCheckHeaderOnHeroAsset && touchesVisualOrCore) {
    for (const n of graph.nodes) {
      if (n.kind === 'title' || n.kind === 'cover') addImpact(n.nodeId, 'HEADER_CONSISTENCY_CHECK');
    }
  }

  const impactedNodes = [];
  const preservedNodes = [];
  let eligibleTotal = 0;

  for (const n of graph.nodes) {
    if (n.kind !== 'self_check') eligibleTotal++;
    if (impactedSet.has(n.nodeId)) {
      impactedNodes.push({
        nodeId: n.nodeId,
        kind: n.kind,
        heading: n.heading,
        nodeRev: n.nodeRev,
        humanLocked: n.humanLocked,
        triggers: [...reasonsByNode.get(n.nodeId)]
      });
    } else if (n.kind !== 'self_check') {
      preservedNodes.push({
        nodeId: n.nodeId,
        status: 'PRESERVED_VERIFIED',
        nodeRev: n.nodeRev
      });
    }
  }

  return {
    changedRefs: [...visited],
    impactedCount: impactedNodes.length,
    preservedCount: preservedNodes.length,
    reReviewReductionPct: graph.nodes.length > 0
      ? Number(((preservedNodes.length / Math.max(1, eligibleTotal)) * 100).toFixed(1))
      : 0,
    impactedNodes,
    preservedNodes
  };
}

module.exports = { computeBlastRadius };
