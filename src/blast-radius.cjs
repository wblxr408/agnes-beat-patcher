'use strict';

function addEdge(map, from, to) {
  let set = map.get(from);
  if (!set) {
    set = new Set();
    map.set(from, set);
  }
  set.add(to);
}

/**
 * Deterministic Blast-Radius Analyzer:
 * Builds adjacency indexes from `graph.reverseDeps`, legacy `demoToAssets`, and generic `relationMap`
 * (e.g., `REQ-01 -> API-02 -> KPI-01` or `TEST-03`), executes deterministic BFS with a visited Set
 * for order-independent multi-hop propagation across ANY anchor namespace, and accumulates per-node
 * impact triggers without duplicates.
 */
function computeBlastRadius(graph, changedRefs = [], {
  demoToAssets = {},
  relationMap = {},
  directed = false,
  alwaysCheckHeaderOnHeroAsset = true,
  heroAnchorPrefixes = null,
  heroAnchorIds = null
} = {}) {
  const anchorToNodes = new Map();
  for (const [refId, nodeIds] of Object.entries(graph.reverseDeps || {})) {
    anchorToNodes.set(refId, Array.isArray(nodeIds) ? nodeIds : [...nodeIds]);
  }

  // Unified adjacency graph combining demoToAssets (always bidirectional) and generic relationMap
  const adjacency = new Map();

  for (const [demoId, rawAssets] of Object.entries(demoToAssets || {})) {
    const assets = Array.isArray(rawAssets) ? rawAssets : (rawAssets ? [rawAssets] : []);
    for (const assetId of assets) {
      addEdge(adjacency, demoId, assetId);
      addEdge(adjacency, assetId, demoId);
    }
  }

  for (const [sourceRef, rawTargets] of Object.entries(relationMap || {})) {
    const targets = Array.isArray(rawTargets) ? rawTargets : (rawTargets ? [rawTargets] : []);
    for (const targetRef of targets) {
      addEdge(adjacency, sourceRef, targetRef);
      if (!directed) {
        addEdge(adjacency, targetRef, sourceRef);
      }
    }
  }

  // Deterministic BFS across all anchor namespaces (order-independent)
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
    const linked = adjacency.get(current);
    if (!linked || linked.size === 0) continue;
    const neighbors = [...linked].sort();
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

  // Profile-aware hero/core anchor header consistency check (prevents 图文打架 / title-spec drift)
  const activeHeroPrefixes = Array.isArray(heroAnchorPrefixes)
    ? heroAnchorPrefixes
    : (graph.profile && Array.isArray(graph.profile.heroAnchorPrefixes) ? graph.profile.heroAnchorPrefixes : ['ASSET']);
  const activeHeroIds = new Set(
    Array.isArray(heroAnchorIds)
      ? heroAnchorIds
      : (graph.profile && Array.isArray(graph.profile.heroAnchorIds) ? graph.profile.heroAnchorIds : ['FACT-01', 'FACT-02'])
  );
  const headerKinds = new Set(
    graph.profile && Array.isArray(graph.profile.headerNodeKinds)
      ? graph.profile.headerNodeKinds
      : ['title', 'cover']
  );

  let touchesVisualOrCore = false;
  for (const r of visited) {
    if (activeHeroIds.has(r) || activeHeroPrefixes.some((p) => r.startsWith(`${p}-`))) {
      touchesVisualOrCore = true;
      break;
    }
  }

  if (alwaysCheckHeaderOnHeroAsset && touchesVisualOrCore) {
    for (const n of graph.nodes) {
      if (headerKinds.has(n.kind)) addImpact(n.nodeId, 'HEADER_CONSISTENCY_CHECK');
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
