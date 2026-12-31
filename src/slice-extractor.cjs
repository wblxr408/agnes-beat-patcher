'use strict';

const graphSliceIndexCache = new WeakMap();
const writerPacketIndexCache = new WeakMap();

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
    if (n.kind === 'beat') {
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
    lastSentences: new Array(beats.length)
  };
  graphSliceIndexCache.set(graph, entry);
  return entry;
}

function getBeatFirstSentence(index, beatIdx) {
  if (index.firstSentences[beatIdx] === undefined) {
    index.firstSentences[beatIdx] = firstSentence(index.beats[beatIdx].content);
  }
  return index.firstSentences[beatIdx];
}

function getBeatLastSentence(index, beatIdx) {
  if (index.lastSentences[beatIdx] === undefined) {
    index.lastSentences[beatIdx] = lastSentence(index.beats[beatIdx].content);
  }
  return index.lastSentences[beatIdx];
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
 * Builds a minimal-context single-beat edit packet (target node + 1-sentence prev/next bridge + ONLY bound facts/redlines).
 * Uses cached graph and writerPacket indexes so slicing all N beats runs in O(N) total time.
 */
function extractMinimalEditSlice(graph, targetNodeId, { writerPacket = null, editInstruction = '' } = {}) {
  const node = graph.nodeMap[targetNodeId];
  if (!node) throw new Error(`找不到目标节点: ${targetNodeId}`);

  const graphIndex = getGraphSliceIndex(graph);
  const beatIdx = graphIndex.beatIndexById.has(targetNodeId) ? graphIndex.beatIndexById.get(targetNodeId) : -1;
  const prevBridge = beatIdx > 0 ? getBeatLastSentence(graphIndex, beatIdx - 1) : null;
  const nextBridge = beatIdx >= 0 && beatIdx < graphIndex.beats.length - 1 ? getBeatFirstSentence(graphIndex, beatIdx + 1) : null;

  const wpIndex = getWriterPacketIndex(writerPacket);
  const boundFacts = wpIndex ? lookupOrdered(node.anchors.facts, wpIndex.factsById) : [];
  const boundDemos = wpIndex ? lookupOrdered(node.anchors.demos, wpIndex.demosById) : [];
  const redlines = writerPacket?.decision_lock?.hard_redlines || [];

  const slicePrompt = [
    `# 局部改稿任务（仅输出 ${node.nodeId} 的替换内容，严禁重吐整篇文章！）`,
    `- 目标节点：\`${node.nodeId}\`（预期版本锁 \`expectedNodeRev=${node.nodeRev}\`）`,
    node.heading ? `- 小标题：${node.heading}` : '',
    prevBridge ? `- 上段尾句衔接：${prevBridge}` : '',
    nextBridge ? `- 下段首句衔接：${nextBridge}` : '',
    `- 修改指令：${editInstruction || '按要求优化本段表达'}`,
    '',
    '## 当前原文',
    node.content,
    boundFacts.length ? '\n## 仅本段绑定事实\n' + boundFacts.map((f) => `- [${f.fact_id}] ${f.claim}（边界：${f.must_keep_boundary}）`).join('\n') : '',
    redlines.length ? '\n## 红线\n' + redlines.map((r) => `- ${r}`).join('\n') : ''
  ].filter(Boolean).join('\n');

  const fullDocChars = graphIndex.fullDocChars;
  const sliceChars = slicePrompt.length;

  return {
    nodeId: node.nodeId,
    expectedNodeRev: node.nodeRev,
    humanLocked: node.humanLocked,
    prevBridge,
    nextBridge,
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

module.exports = { extractMinimalEditSlice };
