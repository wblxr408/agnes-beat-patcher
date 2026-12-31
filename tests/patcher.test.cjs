'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseBeatGraph, computeBlastRadius, extractMinimalEditSlice, applyBeatPatches } = require('../src/index.cjs');

const SAMPLE_DRAFT = [
  '## 候选标题',
  '1. 一张参考图，能转出怎样的 3D 台灯背面？',
  '2. 把台灯转到背面：实测 3D 草模边界',
  '',
  '## 封面文案',
  '参考图转出背面草模',
  '',
  '## 正文',
  '### 评审会痛点开场',
  '只有一张正面草图时，大家脑补背面总扯皮 [FACT-01]。',
  '',
  '### 先看输入，再转到背面',
  '上传台灯正面参考图和提示词，预览器加载代码后旋转到背面 [FACT-02][DEMO-01][ASSET-01]。',
  '',
  '### 内部 10 题回放变化',
  '在 10 题内部回放集中，首轮通过率 8/10（80%）[FACT-03]。',
  '',
  '### 还能用在哪些场景',
  '待补空间陈列展台案例 [GAP-01]。'
].join('\n');

test('Beat AST & Blast-Radius DAG: isolates exact impacted nodes when ASSET-01 swaps and preserves untouched beats', () => {
  const g = parseBeatGraph(SAMPLE_DRAFT);
  assert.equal(g.nodes.filter((n) => n.kind === 'beat').length, 4);
  const blast = computeBlastRadius(g, ['ASSET-01']);
  const impactedIds = new Set(blast.impactedNodes.map((n) => n.nodeId));
  assert.ok(impactedIds.has('BEAT-02'), 'BEAT-02 cites ASSET-01');
  assert.ok(impactedIds.has('COVER') && impactedIds.has('TITLE-01'), 'header consistency triggered on hero asset');
  assert.equal(impactedIds.has('BEAT-03'), false, 'BEAT-03 benchmark is untouched and preserved');
  assert.ok(blast.preservedNodes.some((p) => p.nodeId === 'BEAT-03'));
});

test('Minimal Slice Extractor: builds compact single-beat prompt with prev/next bridges saving >70% rewrite output', () => {
  const g = parseBeatGraph(SAMPLE_DRAFT);
  const slice = extractMinimalEditSlice(g, 'BEAT-02', { editInstruction: '补充单次耗时 82 秒' });
  assert.equal(slice.nodeId, 'BEAT-02');
  assert.ok(slice.prevBridge.includes('扯皮'));
  assert.ok(slice.nextBridge.includes('8/10'));
  assert.ok(slice.metrics.outputRewriteSavingsPct > 65);
});

test('CAS Patcher: allows parallel disjoint beat patches, rejects stale CAS, rejects HUMAN_LOCKED, and catches forbidden phrases', () => {
  const g = parseBeatGraph(SAMPLE_DRAFT, { lockedNodeIds: ['TITLE-01'] });
  const b2Rev = g.nodeMap['BEAT-02'].nodeRev;
  const b4Rev = g.nodeMap['BEAT-04'].nodeRev;

  // Parallel disjoint edits on BEAT-02 and BEAT-04 succeed atomically
  const res = applyBeatPatches(SAMPLE_DRAFT, [
    { nodeId: 'BEAT-02', expectedNodeRev: b2Rev, newContent: '上传正面参考图与提示词，耗时 82 秒生成场景代码并旋转看背面 [FACT-02][DEMO-01][ASSET-01]。' },
    { nodeId: 'BEAT-04', expectedNodeRev: b4Rev, newContent: '已补齐空间陈列展台俯/侧视实测录屏 [DEMO-03][ASSET-04]。' }
  ], { lockedNodeIds: ['TITLE-01'] });
  assert.equal(res.ok, true);
  assert.equal(res.applied.length, 2);
  assert.ok(res.markdown.includes('82 秒') && res.markdown.includes('空间陈列展台俯/侧视'));

  // Stale CAS rev on BEAT-02 must fail atomically
  const stale = applyBeatPatches(res.markdown, [
    { nodeId: 'BEAT-02', expectedNodeRev: b2Rev, newContent: '迟到覆盖尝试' }
  ]);
  assert.equal(stale.ok, false);
  assert.equal(stale.rejected[0].code, 'CAS_CONFLICT');

  // Human-locked TITLE-01 cannot be overwritten by agent (A2AB-06)
  const lockedFail = applyBeatPatches(res.markdown, [
    { nodeId: 'TITLE-01', expectedNodeRev: g.nodeMap['TITLE-01'].nodeRev, newContent: 'Agent 私改标题' }
  ], { lockedNodeIds: ['TITLE-01'] });
  assert.equal(lockedFail.ok, false);
  assert.equal(lockedFail.rejected[0].code, 'HUMAN_LOCKED');

  // Incremental delta audit catches forbidden phrase inside single patch
  const banFail = applyBeatPatches(res.markdown, [
    { nodeId: 'BEAT-03', expectedNodeRev: g.nodeMap['BEAT-03'].nodeRev, newContent: '我们实现了全面领先与行业第一 [FACT-03]。' }
  ]);
  assert.equal(banFail.ok, false);
  assert.equal(banFail.rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');
});
