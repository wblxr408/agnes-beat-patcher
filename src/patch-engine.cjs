'use strict';
const { parseBeatGraph, renderBeatGraph, extractAnchors, revHash } = require('./beat-graph.cjs');

/**
 * Atomic CAS Optimistic-Concurrency Beat Patcher with Human-Lock Guard (A2AB-06)
 * and incremental delta audit (only audits touched nodes!).
 */
function applyBeatPatches(markdown, patches = [], {
  lockedNodeIds = [],
  bannedPhrases = ['颠覆性突破', '全面领先', '行业第一', '只需一句话直出'],
  validRefIds = null,
  allowUnlockOverride = false
} = {}) {
  const graph = parseBeatGraph(markdown, { lockedNodeIds });
  const rejected = [];
  const applied = [];

  // Pre-validate EVERY patch atomically before mutating (all-or-nothing transaction)
  const seenTargets = new Set();
  for (const p of patches) {
    const node = graph.nodeMap[p.nodeId];
    if (!node) {
      rejected.push({ nodeId: p.nodeId, code: 'NODE_NOT_FOUND', detail: `节点 ${p.nodeId} 不存在` });
      continue;
    }
    if (seenTargets.has(p.nodeId)) {
      rejected.push({ nodeId: p.nodeId, code: 'DUPLICATE_TARGET_IN_BATCH', detail: `同一批次重复修改 ${p.nodeId}` });
      continue;
    }
    seenTargets.add(p.nodeId);

    // A2AB-06: Human lock protection (prevents late/stale agent from overwriting human-approved title/paragraph)
    if (node.humanLocked && !allowUnlockOverride) {
      rejected.push({ nodeId: p.nodeId, code: 'HUMAN_LOCKED', detail: `节点 ${p.nodeId} 已被人工锁定，禁止 Agent 覆盖` });
      continue;
    }

    // Optimistic CAS revision check
    if (p.expectedNodeRev && p.expectedNodeRev !== node.nodeRev) {
      rejected.push({
        nodeId: p.nodeId,
        code: 'CAS_CONFLICT',
        detail: `节点 ${p.nodeId} 版本已变化（期望 ${p.expectedNodeRev}，当前 ${node.nodeRev}），请基于最新切片重试`
      });
      continue;
    }

    const nextText = String(p.newContent ?? '').trim();
    if (!nextText) {
      rejected.push({ nodeId: p.nodeId, code: 'EMPTY_PATCH', detail: `节点 ${p.nodeId} 新内容为空` });
      continue;
    }

    // Incremental delta redline check on the patched text ONLY
    const hitBan = bannedPhrases.find((b) => nextText.includes(b));
    if (hitBan) {
      rejected.push({ nodeId: p.nodeId, code: 'DELTA_FORBIDDEN_PHRASE', detail: `新内容命中禁用词「${hitBan}」` });
      continue;
    }

    if (validRefIds) {
      const anchors = extractAnchors((p.newHeading || node.heading || '') + '\n' + nextText);
      const orphan = anchors.all.find((id) => !validRefIds.has(id));
      if (orphan) {
        rejected.push({ nodeId: p.nodeId, code: 'DELTA_ORPHAN_ANCHOR', detail: `新内容引用了未登记锚点 [${orphan}]` });
        continue;
      }
    }
  }

  if (rejected.length > 0) {
    return {
      ok: false,
      docRev: graph.docRev,
      applied: [],
      rejected,
      markdown
    };
  }

  // Commit all validated patches cleanly
  for (const p of patches) {
    const node = graph.nodeMap[p.nodeId];
    const beforeRev = node.nodeRev;
    if (p.newHeading && node.kind === 'beat') node.heading = p.newHeading.trim();
    node.content = p.newContent.trim();
    node.anchors = extractAnchors((node.heading || '') + '\n' + node.content);
    node.nodeRev = revHash(node.kind === 'beat' ? `${node.heading}\n${node.content}` : node.content);
    applied.push({ nodeId: node.nodeId, beforeRev, afterRev: node.nodeRev });
  }

  const nextMarkdown = renderBeatGraph(graph);
  const nextGraph = parseBeatGraph(nextMarkdown, { lockedNodeIds });

  return {
    ok: true,
    beforeDocRev: graph.docRev,
    docRev: nextGraph.docRev,
    applied,
    rejected: [],
    markdown: nextMarkdown
  };
}

module.exports = { applyBeatPatches };
