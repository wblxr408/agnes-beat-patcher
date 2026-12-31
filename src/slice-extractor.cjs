'use strict';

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

/**
 * Builds a minimal-context single-beat edit packet (target node + 1-sentence prev/next bridge + ONLY bound facts/redlines).
 * Cuts edit prompt + completion tokens by ~75-88% vs whole-article rewrite.
 */
function extractMinimalEditSlice(graph, targetNodeId, { writerPacket = null, editInstruction = '' } = {}) {
  const node = graph.nodeMap[targetNodeId];
  if (!node) throw new Error(`找不到目标节点: ${targetNodeId}`);

  const beats = graph.nodes.filter((n) => n.kind === 'beat');
  const beatIdx = beats.findIndex((b) => b.nodeId === targetNodeId);
  const prevBridge = beatIdx > 0 ? lastSentence(beats[beatIdx - 1].content) : null;
  const nextBridge = beatIdx >= 0 && beatIdx < beats.length - 1 ? firstSentence(beats[beatIdx + 1].content) : null;

  const boundFacts = [];
  const boundDemos = [];
  const redlines = writerPacket?.decision_lock?.hard_redlines || [];
  if (writerPacket) {
    const fSet = new Set(node.anchors.facts);
    const dSet = new Set(node.anchors.demos);
    for (const f of (writerPacket.fact_atoms || [])) if (fSet.has(f.fact_id)) boundFacts.push(f);
    for (const d of (writerPacket.demo_storyboard || [])) if (dSet.has(d.demo_id)) boundDemos.push(d);
  }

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

  const fullDocChars = graph.nodes.reduce((sum, n) => sum + (n.heading?.length || 0) + n.content.length, 0);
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
