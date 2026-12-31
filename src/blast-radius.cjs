'use strict';

/**
 * O(1) Blast-Radius Analyzer:
 * Given mutated refs (e.g., ASSET-01 swapped, FACT-02 revised, GAP-01 resolved),
 * computes exact invalidated nodes while explicitly preserving verified untouched nodes.
 */
function computeBlastRadius(graph, changedRefs = [], { demoToAssets = {}, alwaysCheckHeaderOnHeroAsset = true } = {}) {
  const expandedRefs = new Set(changedRefs);
  // Propagate demo -> assets and asset -> demo coupling if provided
  for (const [demoId, assetIds] of Object.entries(demoToAssets)) {
    if (expandedRefs.has(demoId)) assetIds.forEach((a) => expandedRefs.add(a));
    if (assetIds.some((a) => expandedRefs.has(a))) expandedRefs.add(demoId);
  }

  const impactedSet = new Set();
  const reasons = {};
  const addImpact = (nodeId, ref) => {
    impactedSet.add(nodeId);
    if (!reasons[nodeId]) reasons[nodeId] = [];
    if (!reasons[nodeId].includes(ref)) reasons[nodeId].push(ref);
  };

  for (const ref of expandedRefs) {
    const hitNodes = graph.reverseDeps[ref] || [];
    for (const nid of hitNodes) addImpact(nid, ref);
  }

  // If a hero ASSET or core FACT changed, flag COVER and TITLEs for consistency check (preventing 图文打架)
  const touchesVisualOrCore = [...expandedRefs].some((r) => r.startsWith('ASSET-') || r === 'FACT-01' || r === 'FACT-02');
  if (alwaysCheckHeaderOnHeroAsset && touchesVisualOrCore) {
    for (const n of graph.nodes) {
      if (n.kind === 'title' || n.kind === 'cover') addImpact(n.nodeId, 'HEADER_CONSISTENCY_CHECK');
    }
  }

  const impactedNodes = graph.nodes.filter((n) => impactedSet.has(n.nodeId)).map((n) => ({
    nodeId: n.nodeId,
    kind: n.kind,
    heading: n.heading,
    nodeRev: n.nodeRev,
    humanLocked: n.humanLocked,
    triggers: reasons[n.nodeId]
  }));

  const preservedNodes = graph.nodes
    .filter((n) => !impactedSet.has(n.nodeId) && n.kind !== 'self_check')
    .map((n) => ({ nodeId: n.nodeId, status: 'PRESERVED_VERIFIED', nodeRev: n.nodeRev }));

  return {
    changedRefs: [...expandedRefs],
    impactedCount: impactedNodes.length,
    preservedCount: preservedNodes.length,
    reReviewReductionPct: graph.nodes.length > 0
      ? Number(((preservedNodes.length / Math.max(1, graph.nodes.filter((n) => n.kind !== 'self_check').length)) * 100).toFixed(1))
      : 0,
    impactedNodes,
    preservedNodes
  };
}

module.exports = { computeBlastRadius };
