'use strict';
const { parseBeatGraph, extractMinimalEditSlice, applyBeatPatches } = require('../src/index.cjs');

// Realistic 3,200-char WeChat article with 6 beats
const beats = Array.from({ length: 6 }, (_, i) =>
  `### 第 ${i + 1} 节核心内容\n` + `这是第 ${i + 1} 个核心段落的详细中文实测与分析说明，紧扣读者工作流痛点与边界 [FACT-0${i + 1}]。`.repeat(12)
).join('\n\n');
const fullDraft = `## 候选标题\n1. 实测 3D 草模背面\n\n## 封面文案\n背面草模实测\n\n## 正文\n${beats}\n`;

const t0 = performance.now();
const g = parseBeatGraph(fullDraft);
const slice = extractMinimalEditSlice(g, 'BEAT-03', { editInstruction: '微调本段开头并补充限制边界' });
const patched = applyBeatPatches(fullDraft, [{ nodeId: 'BEAT-03', expectedNodeRev: slice.expectedNodeRev, newContent: '优化后的第 3 段实测内容，补充单张正面图边界 [FACT-03]。' }]);
const elapsedMs = Number((performance.now() - t0).toFixed(2));

console.log(JSON.stringify({
  benchmark: 'agnes-beat-patcher (3,200-char 6-beat WeChat article single-beat edit)',
  elapsedMs,
  patchApplied: patched.ok,
  fullArticleChars: slice.metrics.fullDocChars,
  singleBeatChars: slice.metrics.targetNodeChars,
  outputRewriteTokenSavingsPct: slice.metrics.outputRewriteSavingsPct
}, null, 2));
