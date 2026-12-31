'use strict';
const { isSectionNodeKind } = require('./beat-graph.cjs');

const graphSliceIndexCache = new WeakMap();
const writerPacketIndexCache = new WeakMap();
const rejectionGroupCache = new WeakMap();

const CONFLICT_CODES = new Set(['CAS_CONFLICT', 'CAS_MISSING_REV']);
const POLICY_CODES = new Set([
  'DELTA_FORBIDDEN_PHRASE',
  'DELTA_ORPHAN_ANCHOR',
  'STRUCTURAL_BOUNDARY_VIOLATION',
  'POST_PATCH_INVARIANT_VIOLATION',
  'LOCKED_NODE_INTEGRITY_VIOLATION',
  'PROFILE_DRIFT_LOCK_BYPASS',
  'PROFILE_DRIFT_DETECTED',
  'DELTA_RHYTHM_VIOLATION',
  'POLICY_AMBIGUITY_REJECTED',
  'HUMAN_LOCKED',
  'EMPTY_PATCH',
  'EMPTY_HEADING'
]);

const DEFAULT_MAX_GUIDANCE_PER_TARGET = 5;

function summarizeRejections(rejections, maxGuidancePerTarget = DEFAULT_MAX_GUIDANCE_PER_TARGET) {
  const cap = Math.max(1, Math.floor(maxGuidancePerTarget || DEFAULT_MAX_GUIDANCE_PER_TARGET));
  let totalCount = 0;
  let conflictCount = 0;
  let policyRejectionCount = 0;
  const tail = [];

  if (Array.isArray(rejections)) {
    const len = rejections.length;
    for (let i = 0; i < len; i++) {
      const rej = rejections[i];
      if (!rej) continue;
      totalCount += 1;
      const code = rej.code || 'PATCH_REJECTED';
      if (CONFLICT_CODES.has(code)) conflictCount += 1;
      if (POLICY_CODES.has(code)) policyRejectionCount += 1;
    }
    for (let i = len - 1; i >= 0 && tail.length < cap; i--) {
      const rej = rejections[i];
      if (!rej) continue;
      tail.push(rej);
    }
    tail.reverse();
  }

  const recentEntries = new Array(tail.length);
  for (let i = 0; i < tail.length; i++) {
    const rej = tail[i];
    const code = rej.code || 'PATCH_REJECTED';
    recentEntries[i] = {
      code,
      detail: rej.detail || code,
      ...(rej.field ? { field: rej.field } : {}),
      ...(rej.phrase ? { phrase: rej.phrase } : {}),
      ...(rej.currentNodeRev ? { currentNodeRev: rej.currentNodeRev } : {}),
      ...(Array.isArray(rej.affectedLockedNodeIds) && rej.affectedLockedNodeIds.length > 0
        ? { affectedLockedNodeIds: [...rej.affectedLockedNodeIds] }
        : {}),
      guidance: formatGuidanceLine(rej)
    };
  }

  return {
    __isRejectionSummary: true,
    totalCount,
    conflictCount,
    policyRejectionCount,
    maxGuidanceItems: cap,
    recentEntries
  };
}

function getCachedSummary(cacheEntry, bucketKey, list, maxGuidanceItems) {
  const cap = Math.max(1, Math.floor(maxGuidanceItems || DEFAULT_MAX_GUIDANCE_PER_TARGET));
  const key = `${bucketKey}:${cap}`;
  let summary = cacheEntry.summaries.get(key);
  if (!summary) {
    summary = summarizeRejections(list, cap);
    cacheEntry.summaries.set(key, summary);
  }
  return summary;
}

function getGroupedRejections(rejected) {
  const len = rejected.length;
  const first = rejected[0];
  const last = rejected[len - 1];
  const cached = rejectionGroupCache.get(rejected);
  if (cached && cached.len === len && cached.first === first && cached.last === last) {
    return cached;
  }

  const byNode = new Map();
  const docWide = [];
  const allValid = [];
  for (let i = 0; i < len; i++) {
    const r = rejected[i];
    if (!r) continue;
    allValid.push(r);
    if (r.nodeId) {
      let bucket = byNode.get(r.nodeId);
      if (!bucket) {
        bucket = [];
        byNode.set(r.nodeId, bucket);
      }
      bucket.push(r);
    } else {
      docWide.push(r);
    }
  }

  const entry = { len, first, last, byNode, docWide, allValid, summaries: new Map() };
  rejectionGroupCache.set(rejected, entry);
  return entry;
}

function firstSentence(text) {
  const clean = String(text || '').replace(/\n+/g, ' ').trim();
  const m = clean.match(/^.+?[。！？.!?]/);
  return m ? m[0] : clean.slice(0, 90);
}

function lastSentence(text) {
  const clean = String(text || '').replace(/\n+/g, ' ').trim();
  const parts = clean.split(/(?<=[。！？.!?])\s*/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : clean.slice(-90);
}

function splitSentences(text) {
  const clean = String(text || '').replace(/\n+/g, ' ').trim();
  if (!clean) return [];
  const parts = clean.split(/(?<=[。！？.!?])\s*/).filter(Boolean);
  return parts.length ? parts : [clean];
}

function joinSentences(parts) {
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i > 0) {
      const prev = parts[i - 1];
      out += /[。！？]$/.test(prev) ? '' : ' ';
    }
    out += part;
  }
  return out;
}

function formatGuidanceLine(rej) {
  const code = rej.code || 'PATCH_REJECTED';
  const detail = rej.detail ? String(rej.detail) : code;
  if (code === 'CAS_CONFLICT') {
    return `[${code}] ${detail}（请使用最新 expectedNodeRev 并参考扩展后的相邻上下文重新生成补丁）`;
  }
  if (code === 'DELTA_FORBIDDEN_PHRASE') {
    const phraseHint = rej.phrase ? `，移除禁用词「${rej.phrase}」` : '';
    return `[${code}] ${detail}（请改写为客观克制表达${phraseHint}）`;
  }
  if (code === 'STRUCTURAL_BOUNDARY_VIOLATION') {
    return `[${code}] ${detail}（请勿在正文中引入未围栏的结构标题或未闭合代码块）`;
  }
  if (code === 'DELTA_ORPHAN_ANCHOR') {
    return `[${code}] ${detail}（请仅引用已登记的合法锚点）`;
  }
  if (code === 'DELTA_RHYTHM_VIOLATION') {
    return `[${code}] ${detail}（请拆分为更短的移动端段落）`;
  }
  if (code === 'PROFILE_DRIFT_LOCK_BYPASS') {
    return `[${code}] ${detail}（请保留当前文档 Profile 的关键结构或锚点信号，避免导致已锁定节点失锁）`;
  }
  if (code === 'PROFILE_DRIFT_DETECTED') {
    return `[${code}] ${detail}（请保留当前文档 Profile 的结构与节点标识，避免自动识别发生 Profile 漂移）`;
  }
  return `[${code}] ${detail}`;
}

/**
 * Runtime adaptive context controller:
 * Tracks per-node CAS conflict and policy rejection history; expands neighbor bridge context
 * (1 -> up to 3 sentences) and attaches recent rejection guidance on failures, then smoothly
 * shrinks bridge context back down to minimal 1 sentence once patches succeed cleanly.
 */
class PatchFeedbackTracker {
  constructor({
    minBridgeSentences = 1,
    maxBridgeSentences = 3,
    maxGuidanceItems = 5,
    decayStepOnSuccess = 1
  } = {}) {
    this.minBridgeSentences = Math.max(1, Math.floor(minBridgeSentences));
    this.maxBridgeSentences = Math.max(this.minBridgeSentences, Math.floor(maxBridgeSentences));
    this.maxGuidanceItems = Math.max(1, Math.floor(maxGuidanceItems));
    this.decayStepOnSuccess = Math.max(1, Math.floor(decayStepOnSuccess));
    this._nodes = new Map();
  }

  _ensure(nodeId) {
    let state = this._nodes.get(nodeId);
    if (!state) {
      state = {
        nodeId,
        bridgeSentences: this.minBridgeSentences,
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        conflictCount: 0,
        policyRejectionCount: 0,
        recentRejections: [],
        lastOutcome: null,
        lastUpdatedAt: null
      };
      this._nodes.set(nodeId, state);
    }
    return state;
  }

  /**
   * Records a patch outcome for `nodeId`.
   * Accepts either a full `applyBeatPatches()` result object, a single `{ ok, code, detail }` object,
   * and an optional pre-grouped `nodeRejections` array to avoid O(N^2) filtering across large batches.
   */
  recordPatchResult(nodeId, result, pregroupedRejections = null) {
    if (!nodeId) throw new Error('recordPatchResult requires a non-empty nodeId');
    const state = this._ensure(nodeId);
    const now = Date.now();

    const isSuccess = Boolean(
      result &&
      result.ok === true &&
      (!Array.isArray(result.rejected) || result.rejected.length === 0)
    );

    if (isSuccess) {
      state.consecutiveSuccesses += 1;
      state.consecutiveFailures = 0;
      state.totalSuccesses += 1;
      state.bridgeSentences = Math.max(
        this.minBridgeSentences,
        state.bridgeSentences - this.decayStepOnSuccess
      );
      state.recentRejections = [];
      state.lastOutcome = 'success';
      state.lastUpdatedAt = now;
      return this.getSliceConfig(nodeId);
    }

    // Collect or reuse a compact O(1)-mergeable rejection summary to prevent O(N^2) fan-out
    let summary = null;
    if (pregroupedRejections && pregroupedRejections.__isRejectionSummary === true && pregroupedRejections.totalCount > 0) {
      summary = pregroupedRejections;
    } else if (Array.isArray(pregroupedRejections) && pregroupedRejections.length > 0) {
      summary = summarizeRejections(pregroupedRejections, this.maxGuidanceItems);
    } else if (result && Array.isArray(result.rejected) && result.rejected.length > 0) {
      const grouped = getGroupedRejections(result.rejected);
      const matched = grouped.byNode.get(nodeId);
      if (matched && matched.length > 0) {
        summary = summarizeRejections(matched, this.maxGuidanceItems);
      } else if (grouped.docWide.length > 0) {
        summary = getCachedSummary(grouped, 'docWide', grouped.docWide, this.maxGuidanceItems);
      } else if (grouped.allValid.length > 0) {
        summary = getCachedSummary(grouped, 'allValid', grouped.allValid, this.maxGuidanceItems);
      }
    } else if (result && typeof result === 'object' && (result.code || result.detail)) {
      summary = summarizeRejections([result], this.maxGuidanceItems);
    }

    if (!summary || summary.totalCount === 0) {
      summary = summarizeRejections([{ nodeId, code: 'PATCH_REJECTED', detail: '补丁应用失败' }], this.maxGuidanceItems);
    }

    state.consecutiveFailures += 1;
    state.consecutiveSuccesses = 0;
    state.totalFailures += 1;
    state.bridgeSentences = Math.min(this.maxBridgeSentences, state.bridgeSentences + 1);
    state.lastOutcome = 'failure';
    state.lastUpdatedAt = now;

    state.conflictCount += summary.conflictCount;
    state.policyRejectionCount += summary.policyRejectionCount;

    for (let i = 0; i < summary.recentEntries.length; i++) {
      const entry = summary.recentEntries[i];
      state.recentRejections.push({
        ...entry,
        ...(entry.affectedLockedNodeIds ? { affectedLockedNodeIds: [...entry.affectedLockedNodeIds] } : {}),
        timestamp: now
      });
    }

    if (state.recentRejections.length > this.maxGuidanceItems) {
      state.recentRejections = state.recentRejections.slice(-this.maxGuidanceItems);
    }

    return this.getSliceConfig(nodeId);
  }

  getSliceConfig(nodeId) {
    const state = this._nodes.get(nodeId);
    if (!state) {
      return {
        nodeId,
        bridgeSentences: this.minBridgeSentences,
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        conflictCount: 0,
        policyRejectionCount: 0,
        recentRejections: [],
        guidance: [],
        lastOutcome: null
      };
    }
    return {
      nodeId: state.nodeId,
      bridgeSentences: state.bridgeSentences,
      consecutiveFailures: state.consecutiveFailures,
      consecutiveSuccesses: state.consecutiveSuccesses,
      totalFailures: state.totalFailures,
      totalSuccesses: state.totalSuccesses,
      conflictCount: state.conflictCount,
      policyRejectionCount: state.policyRejectionCount,
      recentRejections: state.recentRejections.map((r) => ({
        ...r,
        ...(r.affectedLockedNodeIds ? { affectedLockedNodeIds: [...r.affectedLockedNodeIds] } : {})
      })),
      guidance: state.recentRejections.map((r) => r.guidance),
      lastOutcome: state.lastOutcome
    };
  }

  getState(nodeId) {
    return this.getSliceConfig(nodeId);
  }

  reset(nodeId) {
    if (nodeId) {
      this._nodes.delete(nodeId);
    } else {
      this._nodes.clear();
    }
  }

  snapshot() {
    const out = {};
    for (const nodeId of this._nodes.keys()) {
      out[nodeId] = this.getSliceConfig(nodeId);
    }
    return out;
  }
}

function getGraphSliceIndex(graph) {
  const cached = graphSliceIndexCache.get(graph);
  if (
    cached &&
    cached.nodesRef === graph.nodes &&
    cached.nodeCount === graph.nodes.length &&
    cached.docRev === graph.docRev
  ) {
    return cached;
  }

  const beats = [];
  const beatIndexById = new Map();
  let fullDocChars = 0;

  for (let i = 0; i < graph.nodes.length; i++) {
    const n = graph.nodes[i];
    fullDocChars += (n.heading ? n.heading.length : 0) + (n.content ? n.content.length : 0);
    if (isSectionNodeKind(n.kind)) {
      beatIndexById.set(n.nodeId, beats.length);
      beats.push(n);
    }
  }

  const entry = {
    nodesRef: graph.nodes,
    nodeCount: graph.nodes.length,
    docRev: graph.docRev,
    beats,
    beatIndexById,
    fullDocChars,
    firstSentences: new Array(beats.length),
    lastSentences: new Array(beats.length),
    splitSentences: new Array(beats.length)
  };
  graphSliceIndexCache.set(graph, entry);
  return entry;
}

function getBeatSentences(index, beatIdx) {
  if (index.splitSentences[beatIdx] === undefined) {
    index.splitSentences[beatIdx] = splitSentences(index.beats[beatIdx].content);
  }
  return index.splitSentences[beatIdx];
}

function getBeatFirstBridge(index, beatIdx, sentenceCount) {
  if (sentenceCount <= 1) {
    if (index.firstSentences[beatIdx] === undefined) {
      index.firstSentences[beatIdx] = firstSentence(index.beats[beatIdx].content);
    }
    return index.firstSentences[beatIdx];
  }
  const parts = getBeatSentences(index, beatIdx);
  if (parts.length === 0) return '';
  return joinSentences(parts.slice(0, sentenceCount));
}

function getBeatLastBridge(index, beatIdx, sentenceCount) {
  if (sentenceCount <= 1) {
    if (index.lastSentences[beatIdx] === undefined) {
      index.lastSentences[beatIdx] = lastSentence(index.beats[beatIdx].content);
    }
    return index.lastSentences[beatIdx];
  }
  const parts = getBeatSentences(index, beatIdx);
  if (parts.length === 0) return '';
  return joinSentences(parts.slice(-sentenceCount));
}

function findPrevNonEmptyBeatIdx(index, startIdx) {
  for (let i = startIdx - 1; i >= 0; i--) {
    if (index.beats[i].content && /\S/.test(index.beats[i].content)) return i;
  }
  return -1;
}

function findNextNonEmptyBeatIdx(index, startIdx) {
  for (let i = startIdx + 1; i < index.beats.length; i++) {
    if (index.beats[i].content && /\S/.test(index.beats[i].content)) return i;
  }
  return -1;
}

function getWriterPacketIndex(writerPacket) {
  if (!writerPacket || typeof writerPacket !== 'object') return null;

  const factAtoms = Array.isArray(writerPacket.fact_atoms) ? writerPacket.fact_atoms : [];
  const demoStoryboard = Array.isArray(writerPacket.demo_storyboard) ? writerPacket.demo_storyboard : [];

  const cached = writerPacketIndexCache.get(writerPacket);
  if (
    cached &&
    cached.factAtomsRef === factAtoms &&
    cached.factAtomsLen === factAtoms.length &&
    cached.demoRef === demoStoryboard &&
    cached.demoLen === demoStoryboard.length
  ) {
    return cached;
  }

  const factsById = new Map();
  for (let i = 0; i < factAtoms.length; i++) {
    const f = factAtoms[i];
    if (!f || f.fact_id == null) continue;
    let bucket = factsById.get(f.fact_id);
    if (!bucket) {
      bucket = [];
      factsById.set(f.fact_id, bucket);
    }
    bucket.push({ item: f, order: i });
  }

  const demosById = new Map();
  for (let i = 0; i < demoStoryboard.length; i++) {
    const d = demoStoryboard[i];
    if (!d || d.demo_id == null) continue;
    let bucket = demosById.get(d.demo_id);
    if (!bucket) {
      bucket = [];
      demosById.set(d.demo_id, bucket);
    }
    bucket.push({ item: d, order: i });
  }

  const entry = {
    factAtomsRef: factAtoms,
    factAtomsLen: factAtoms.length,
    demoRef: demoStoryboard,
    demoLen: demoStoryboard.length,
    factsById,
    demosById
  };
  writerPacketIndexCache.set(writerPacket, entry);
  return entry;
}

function lookupOrdered(ids, indexMap) {
  if (!ids || ids.length === 0) return [];
  const hits = [];
  for (let i = 0; i < ids.length; i++) {
    const bucket = indexMap.get(ids[i]);
    if (!bucket) continue;
    for (let j = 0; j < bucket.length; j++) {
      hits.push(bucket[j]);
    }
  }
  if (hits.length > 1) {
    hits.sort((a, b) => a.order - b.order);
  }
  const out = new Array(hits.length);
  for (let i = 0; i < hits.length; i++) out[i] = hits[i].item;
  return out;
}

/**
 * Builds a minimal-context single-beat/section edit packet (target node + adaptive prev/next bridge
 * + ONLY bound facts/redlines + optional rejection guidance from PatchFeedbackTracker).
 * Uses cached graph and writerPacket indexes so slicing all N sections runs in O(N) total time.
 */
function extractMinimalEditSlice(graph, targetNodeId, {
  writerPacket = null,
  editInstruction = '',
  bridgeSentences = null,
  feedbackTracker = null,
  rejectionGuidance = null
} = {}) {
  const node = graph.nodeMap[targetNodeId];
  if (!node) throw new Error(`找不到目标节点: ${targetNodeId}`);

  const trackerConfig = feedbackTracker && typeof feedbackTracker.getSliceConfig === 'function'
    ? feedbackTracker.getSliceConfig(targetNodeId)
    : null;

  const effectiveBridgeSentences = Number.isInteger(bridgeSentences) && bridgeSentences >= 1
    ? bridgeSentences
    : (trackerConfig ? trackerConfig.bridgeSentences : 1);

  const guidance = Array.isArray(rejectionGuidance)
    ? rejectionGuidance.filter(Boolean)
    : (trackerConfig ? trackerConfig.guidance : []);

  const graphIndex = getGraphSliceIndex(graph);
  const beatIdx = graphIndex.beatIndexById.has(targetNodeId) ? graphIndex.beatIndexById.get(targetNodeId) : -1;
  const prevIdx = beatIdx >= 0 ? findPrevNonEmptyBeatIdx(graphIndex, beatIdx) : -1;
  const nextIdx = beatIdx >= 0 ? findNextNonEmptyBeatIdx(graphIndex, beatIdx) : -1;
  const prevBridge = prevIdx >= 0 ? getBeatLastBridge(graphIndex, prevIdx, effectiveBridgeSentences) : null;
  const nextBridge = nextIdx >= 0 ? getBeatFirstBridge(graphIndex, nextIdx, effectiveBridgeSentences) : null;

  const parentNode = node.parentSectionId ? graph.nodeMap[node.parentSectionId] : null;

  const wpIndex = getWriterPacketIndex(writerPacket);
  const boundFacts = wpIndex ? lookupOrdered(node.anchors.facts, wpIndex.factsById) : [];
  const boundDemos = wpIndex ? lookupOrdered(node.anchors.demos, wpIndex.demosById) : [];
  const redlines = writerPacket?.decision_lock?.hard_redlines || [];

  const slicePrompt = [
    `# 局部改稿任务（仅输出 ${node.nodeId} 的替换内容，严禁重吐整篇文章！）`,
    `- 目标节点：\`${node.nodeId}\`（预期版本锁 \`expectedNodeRev=${node.nodeRev}\`）`,
    graph.profileId ? `- 文档 Profile：\`${graph.profileId}\`` : '',
    parentNode && parentNode.heading ? `- 所属上级章节：${parentNode.heading}` : '',
    node.heading ? `- 小标题：${node.heading}` : '',
    prevBridge ? `- 上段尾句衔接（${effectiveBridgeSentences} 句）：${prevBridge}` : '',
    nextBridge ? `- 下段首句衔接（${effectiveBridgeSentences} 句）：${nextBridge}` : '',
    `- 修改指令：${editInstruction || '按要求优化本段表达'}`,
    '',
    '## 当前原文',
    node.content,
    boundFacts.length ? '\n## 仅本段绑定事实\n' + boundFacts.map((f) => `- [${f.fact_id}] ${f.claim}（边界：${f.must_keep_boundary}）`).join('\n') : '',
    redlines.length ? '\n## 红线\n' + redlines.map((r) => `- ${r}`).join('\n') : '',
    guidance.length ? '\n## 近期补丁拒绝/冲突修复指引\n' + guidance.map((g) => `- ${g}`).join('\n') : ''
  ].filter(Boolean).join('\n');

  const fullDocChars = graphIndex.fullDocChars;
  const sliceChars = slicePrompt.length;

  return {
    nodeId: node.nodeId,
    expectedNodeRev: node.nodeRev,
    humanLocked: node.humanLocked,
    prevBridge,
    nextBridge,
    bridgeSentences: effectiveBridgeSentences,
    rejectionGuidance: guidance,
    adaptation: {
      adaptive: Boolean(trackerConfig),
      bridgeSentences: effectiveBridgeSentences,
      consecutiveFailures: trackerConfig ? trackerConfig.consecutiveFailures : 0,
      conflictCount: trackerConfig ? trackerConfig.conflictCount : 0,
      policyRejectionCount: trackerConfig ? trackerConfig.policyRejectionCount : 0,
      guidanceCount: guidance.length
    },
    boundFactsCount: boundFacts.length,
    boundDemosCount: boundDemos.length,
    slicePrompt,
    metrics: {
      fullDocChars,
      targetNodeChars: node.content.length,
      slicePromptChars: sliceChars,
      outputRewriteSavingsPct: fullDocChars > 0 ? Number((((fullDocChars - node.content.length) / fullDocChars) * 100).toFixed(1)) : 0
    }
  };
}

module.exports = {
  extractMinimalEditSlice,
  PatchFeedbackTracker,
  summarizeRejections
};
