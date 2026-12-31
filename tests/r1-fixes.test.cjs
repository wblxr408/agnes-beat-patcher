'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseBeatGraph,
  renderBeatGraph,
  extractAnchors,
  computeBlastRadius,
  extractMinimalEditSlice,
  applyBeatPatches,
  normalizeForPolicyCheck
} = require('../src/index.cjs');

test('Fix 1 (P0): byte-identical round-trip & surgical splicing preserve YAML frontmatter, CRLF, indentation, blank lines, cover lists, and title markers', () => {
  const complexLf = [
    '---',
    'title: 3D 台灯草模实测',
    'tags:',
    '  - 3D',
    '  - 工作流',
    '---',
    '',
    '# 文档总标题（正文前未改动保留内容）',
    '',
    '## 候选标题',
    '（备选说明行应原样保留）',
    '  - 标题甲：一张正面图转出背面 [FACT-01]',
    '  * 标题乙：实测边界记录',
    '10、标题丙：工作流复盘',
    '',
    '## 封面文案',
    '',
    '- 主文案：单图转 3D 背面',
    '  - 子项：含耗时与边界',
    '- 副文案：实测记录 [ASSET-01]',
    '',
    '',
    '## 正文',
    '',
    '### 第一节 痛点开场',
    '',
    '  - 缩进列表项一 [FACT-01]',
    '  - 缩进列表项二',
    '',
    '',
    '### 第二节 实测过程',
    '原始实测段落 [FACT-02][DEMO-01]。',
    '',
    '## 附录（未识别二级章节应原样保留）',
    '保留的附录文字。',
    '',
    '## 自检清单（自定义标题）',
    '- 已核实口径',
    '- 保留不确定性'
  ].join('\n');

  const g = parseBeatGraph(complexLf);
  assert.equal(g.rawSource, complexLf);
  assert.equal(renderBeatGraph(g), complexLf, 'renderBeatGraph must be byte-identical on untouched AST');

  const emptyPatchRes = applyBeatPatches(complexLf, []);
  assert.equal(emptyPatchRes.ok, true);
  assert.equal(emptyPatchRes.markdown, complexLf, 'empty patches must be byte-identical');

  // Verify exact character spans align with rawSource
  const t1 = g.nodeMap['TITLE-01'];
  assert.equal(complexLf.slice(t1.contentStart, t1.contentEnd), t1.content);
  assert.equal(complexLf.slice(t1.nodeStart, t1.nodeEnd), '  - 标题甲：一张正面图转出背面 [FACT-01]');

  const cover = g.nodeMap['COVER'];
  assert.equal(complexLf.slice(cover.contentStart, cover.contentEnd), cover.content);
  assert.ok(cover.content.includes('\n  - 子项：含耗时与边界\n'), 'cover list must NOT be flattened');

  const b1 = g.nodeMap['BEAT-01'];
  assert.equal(complexLf.slice(b1.headingStart, b1.headingEnd), b1.heading);
  assert.equal(complexLf.slice(b1.contentStart, b1.contentEnd), b1.content);
  assert.ok(b1.content.startsWith('  - 缩进列表项一'), 'leading indentation must be preserved');

  // Surgical patch on BEAT-02 only must leave all untouched regions byte-identical
  const b2 = g.nodeMap['BEAT-02'];
  const patched = applyBeatPatches(complexLf, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: b2.nodeRev,
    newContent: '更新后的实测段落，耗时 82 秒 [FACT-02][DEMO-01]。'
  }]);
  assert.equal(patched.ok, true);
  const expectedSurgical = complexLf.slice(0, b2.contentStart)
    + '更新后的实测段落，耗时 82 秒 [FACT-02][DEMO-01]。'
    + complexLf.slice(b2.contentEnd);
  assert.equal(patched.markdown, expectedSurgical, 'only target beat content span may change');

  // Verify CRLF round-trip and CRLF preservation on multi-line patch
  const complexCrlf = complexLf.replace(/\n/g, '\r\n') + '\r\n';
  const gCrlf = parseBeatGraph(complexCrlf);
  assert.equal(renderBeatGraph(gCrlf), complexCrlf, 'CRLF no-op round-trip must be byte-identical');
  const crlfPatch = applyBeatPatches(complexCrlf, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: gCrlf.nodeMap['BEAT-02'].nodeRev,
    newContent: '第一行更新\n第二行更新 [FACT-02]。'
  }]);
  assert.equal(crlfPatch.ok, true);
  assert.ok(crlfPatch.markdown.includes('第一行更新\r\n第二行更新 [FACT-02]。'));
  assert.equal(crlfPatch.markdown.replace(/\r\n/g, '').includes('\n'), false, 'no stray bare LF in CRLF document');
});

test('Fix 2 (P0): rejects H2/H3 structural heading injection, unclosed fences, and newlines in newHeading/titles; protects HUMAN_LOCKED atomically', () => {
  const md = [
    '## 候选标题',
    '1. 锁定标题一',
    '2. 标题二',
    '',
    '## 正文',
    '### 第一节',
    '原始第一节内容 [FACT-01]。',
    '',
    '### 第二节（人工已锁）',
    '人工核定的第二节核心结论 [FACT-02]。'
  ].join('\n');

  const g = parseBeatGraph(md, { lockedNodeIds: ['BEAT-02', 'TITLE-01'] });
  const b1Rev = g.nodeMap['BEAT-01'].nodeRev;
  const t2Rev = g.nodeMap['TITLE-02'].nodeRev;

  // Attempt 1: Inject ### Fake inside BEAT-01 content (previously shifted BEAT-02 lock to Fake!)
  const h3Inject = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: b1Rev,
    newContent: '合法开场 [FACT-01]。\n### Fake 注入段落\n企图抢占 BEAT-02 锁位'
  }], { lockedNodeIds: ['BEAT-02', 'TITLE-01'] });
  assert.equal(h3Inject.ok, false);
  assert.equal(h3Inject.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
  assert.equal(h3Inject.rejected[0].field, 'newContent');
  assert.equal(h3Inject.markdown, md, 'original markdown must remain unchanged on rejection');

  // Attempt 2: Inject ## 候选标题 (H2 section switch) inside BEAT-01 content
  const h2Inject = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: b1Rev,
    newContent: '合法开场 [FACT-01]。\n## 正文\n伪造新章节'
  }], { lockedNodeIds: ['BEAT-02'] });
  assert.equal(h2Inject.ok, false);
  assert.equal(h2Inject.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
  assert.equal(h2Inject.markdown, md);

  // Attempt 3: Inject unclosed fenced code block to swallow next beat heading
  const unclosedFence = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: b1Rev,
    newContent: '合法开场 [FACT-01]。\n```markdown\n未闭合的代码块'
  }], { lockedNodeIds: ['BEAT-02'] });
  assert.equal(unclosedFence.ok, false);
  assert.equal(unclosedFence.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
  assert.equal(unclosedFence.markdown, md);

  // Attempt 4: Backtick inline code on fence-like line must NOT hide an unfenced H3 on next line (CommonMark §4.5)
  const fakeFenceBypass = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: b1Rev,
    newContent: '```inline code```\n### Fake 绕过围栏注入\n篡改内容'
  }], { lockedNodeIds: ['BEAT-02'] });
  assert.equal(fakeFenceBypass.ok, false);
  assert.equal(fakeFenceBypass.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
  assert.equal(fakeFenceBypass.markdown, md);

  // Attempt 5: Inject newline inside newHeading
  const headingNewline = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: b1Rev,
    newHeading: '第一节改名\n### Fake 注入标题',
    newContent: '合法正文 [FACT-01]。'
  }], { lockedNodeIds: ['BEAT-02'] });
  assert.equal(headingNewline.ok, false);
  assert.equal(headingNewline.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
  assert.equal(headingNewline.rejected[0].field, 'newHeading');
  assert.equal(headingNewline.markdown, md);

  // Attempt 6: Inject conflicting explicit beat ID inside newHeading
  const idHijack = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: b1Rev,
    newHeading: '[BEAT-02] 企图劫持锁位',
    newContent: '合法正文 [FACT-01]。'
  }], { lockedNodeIds: ['BEAT-02'] });
  assert.equal(idHijack.ok, false);
  assert.equal(idHijack.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
  assert.equal(idHijack.rejected[0].field, 'newHeading');
  assert.equal(idHijack.markdown, md);

  // Attempt 7: Inject newline inside title content to shift subsequent title IDs
  const titleNewline = applyBeatPatches(md, [{
    nodeId: 'TITLE-02',
    expectedNodeRev: t2Rev,
    newContent: '新标题二\n3. 注入标题三'
  }], { lockedNodeIds: ['TITLE-01'] });
  assert.equal(titleNewline.ok, false);
  assert.equal(titleNewline.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
  assert.equal(titleNewline.markdown, md);

  // Allowed case: ### inside a properly closed fenced code block + escaped \### + H4
  const validFenced = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: b1Rev,
    newContent: [
      '合法更新 [FACT-01]。',
      '#### 四级子标题允许',
      '\\### 转义井号允许',
      '```markdown',
      '### 代码围栏内的假标题允许',
      '## 围栏内二级标题允许',
      '```'
    ].join('\n')
  }], { lockedNodeIds: ['BEAT-02', 'TITLE-01'] });
  assert.equal(validFenced.ok, true);
  const afterGraph = parseBeatGraph(validFenced.markdown, { lockedNodeIds: ['BEAT-02', 'TITLE-01'] });
  assert.equal(afterGraph.nodes.filter((n) => n.kind === 'beat').length, 2);
  assert.equal(afterGraph.nodeMap['BEAT-02'].nodeRev, g.nodeMap['BEAT-02'].nodeRev);
  assert.equal(afterGraph.nodeMap['BEAT-02'].humanLocked, true);
  assert.equal(afterGraph.nodeMap['BEAT-02'].content, '人工核定的第二节核心结论 [FACT-02]。');
});

test('Fix 3 (P1): duplicate explicit IDs throw/reject with line numbers, generated IDs avoid collisions, and CAS requires non-empty expectedNodeRev unless force===true', () => {
  const dupMd = [
    '## 正文',
    '### [BEAT-02] 第一段',
    '内容一',
    '',
    '### [BEAT-02] 第二段（重复显式 ID）',
    '内容二'
  ].join('\n');

  assert.throws(
    () => parseBeatGraph(dupMd),
    (err) => {
      assert.equal(err.code, 'DUPLICATE_EXPLICIT_ID');
      assert.equal(err.nodeId, 'BEAT-02');
      assert.deepEqual(err.lines, [2, 5]);
      assert.match(err.message, /line 5/);
      assert.match(err.message, /line 2/);
      return true;
    }
  );

  const dupPatchRes = applyBeatPatches(dupMd, [{ nodeId: 'BEAT-02', force: true, newContent: '新内容' }]);
  assert.equal(dupPatchRes.ok, false);
  assert.equal(dupPatchRes.rejected[0].code, 'DUPLICATE_EXPLICIT_ID');
  assert.deepEqual(dupPatchRes.rejected[0].lines, [2, 5]);
  assert.equal(dupPatchRes.markdown, dupMd);

  // Collision-free generated IDs skipping explicit IDs (both forward and backward references)
  const mixedIdsMd = [
    '## 正文',
    '### 无编号开篇（应跳过后续显式编号）',
    '段落 A',
    '',
    '### [BEAT-02] 显式二号',
    '段落 B',
    '',
    '### [BEAT-01] 显式一号',
    '段落 C',
    '',
    '### 无编号收尾（应顺延分配）',
    '段落 D'
  ].join('\n');

  const mixedGraph = parseBeatGraph(mixedIdsMd);
  const beatIds = mixedGraph.nodes.filter((n) => n.kind === 'beat').map((n) => n.nodeId);
  assert.deepEqual(beatIds, ['BEAT-03', 'BEAT-02', 'BEAT-01', 'BEAT-04']);
  assert.equal(Object.keys(mixedGraph.nodeMap).length, mixedGraph.nodes.length);

  // Mandatory non-empty expectedNodeRev unless force === true
  const simpleMd = '## 正文\n### 第一节\n原始内容 [FACT-01]。';
  const simpleGraph = parseBeatGraph(simpleMd);
  const curRev = simpleGraph.nodeMap['BEAT-01'].nodeRev;

  const missingRev = applyBeatPatches(simpleMd, [{ nodeId: 'BEAT-01', newContent: '试图跳过 CAS' }]);
  assert.equal(missingRev.ok, false);
  assert.equal(missingRev.rejected[0].code, 'CAS_MISSING_REV');
  assert.equal(missingRev.rejected[0].currentNodeRev, curRev);

  const emptyRev = applyBeatPatches(simpleMd, [{ nodeId: 'BEAT-01', expectedNodeRev: '   ', newContent: '空版本锁' }]);
  assert.equal(emptyRev.ok, false);
  assert.equal(emptyRev.rejected[0].code, 'CAS_MISSING_REV');
  assert.equal(emptyRev.rejected[0].currentNodeRev, curRev);

  const truthyNonBoolForce = applyBeatPatches(simpleMd, [{ nodeId: 'BEAT-01', force: 'true', newContent: '非布尔 force' }]);
  assert.equal(truthyNonBoolForce.ok, false);
  assert.equal(truthyNonBoolForce.rejected[0].code, 'CAS_MISSING_REV');

  // Structured expectedNodeRev & currentNodeRev on CAS_CONFLICT
  const conflict = applyBeatPatches(simpleMd, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: 'deadbeef00000000',
    newContent: '陈旧版本写入'
  }]);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.rejected[0].code, 'CAS_CONFLICT');
  assert.equal(conflict.rejected[0].expectedNodeRev, 'deadbeef00000000');
  assert.equal(conflict.rejected[0].currentNodeRev, curRev);

  // Explicit force === true bypasses CAS (but still respects HUMAN_LOCKED)
  const forcedOk = applyBeatPatches(simpleMd, [{
    nodeId: 'BEAT-01',
    force: true,
    newContent: '显式强制更新 [FACT-01]。'
  }]);
  assert.equal(forcedOk.ok, true);
  assert.ok(forcedOk.markdown.includes('显式强制更新'));

  const forcedLocked = applyBeatPatches(simpleMd, [{
    nodeId: 'BEAT-01',
    force: true,
    newContent: '强制写入锁定节点'
  }], { lockedNodeIds: ['BEAT-01'] });
  assert.equal(forcedLocked.ok, false);
  assert.equal(forcedLocked.rejected[0].code, 'HUMAN_LOCKED');
});

test('Fix 4 (P1): fenced code blocks (``` / ~~~) and inline code spans ignore fake headings and fake anchors while preserving raw text', () => {
  const md = [
    '## 正文',
    '### 示例说明与 `BEAT-99` `[FACT-98]` 语法 [FACT-01]',
    '行内代码中的 `[FACT-99]` 和 ``[DEMO-99]`` 不应被提取，转义反引号 \\`[FACT-02]\\` 应被提取。',
    '',
    '```markdown',
    '### Fake Heading Inside Backtick Fence',
    '## 正文',
    '这里提到的 [FACT-97][ASSET-99] 仅作代码演示。',
    '```',
    '',
    '~~~text',
    '### Fake Heading Inside Tilde Fence',
    '[DEMO-98][GAP-99]',
    '~~~',
    '',
    '````markdown',
    '```',
    '### Nested 4-backtick Fence Heading',
    '[ASSET-98]',
    '```',
    '````',
    '',
    '最后真实锚点是 [DEMO-01]。'
  ].join('\n');

  const g = parseBeatGraph(md);
  const beats = g.nodes.filter((n) => n.kind === 'beat');
  assert.equal(beats.length, 1, 'headings inside backtick, tilde, and nested fences must NOT split beats');
  assert.equal(beats[0].nodeId, 'BEAT-01', 'inline-code `BEAT-99` in heading must NOT become explicit ID');
  assert.deepEqual(beats[0].anchors.facts, ['FACT-01', 'FACT-02']);
  assert.deepEqual(beats[0].anchors.demos, ['DEMO-01']);
  assert.deepEqual(beats[0].anchors.assets, []);
  assert.deepEqual(beats[0].anchors.gaps, []);

  assert.equal(g.reverseDeps['FACT-99'], undefined);
  assert.equal(g.reverseDeps['ASSET-99'], undefined);
  assert.equal(g.reverseDeps['DEMO-98'], undefined);
  assert.deepEqual(g.reverseDeps['FACT-01'], ['BEAT-01']);

  // Direct extractAnchors test
  const direct = extractAnchors('`[FACT-99]` ``[ASSET-99]`` [FACT-05]\n```\n[DEMO-99]\n```\n~~~\n[GAP-99]\n~~~\n[ASSET-02]');
  assert.deepEqual(direct.all, ['FACT-05', 'ASSET-02']);

  // Original fenced and inline code text remains verbatim
  assert.ok(beats[0].content.includes('### Fake Heading Inside Backtick Fence'));
  assert.ok(beats[0].content.includes('### Fake Heading Inside Tilde Fence'));
  assert.equal(renderBeatGraph(g), md);
});

test('Fix 5 (P1): normalizeForPolicyCheck catches forbidden phrases in BOTH newHeading and newContent including invisible Unicode & NFKC variants', () => {
  assert.equal(
    normalizeForPolicyCheck('全\u200B面\u200C领\u200D先\u00AD\uFEFF\u2060\u202E'),
    '全面领先'
  );
  assert.equal(normalizeForPolicyCheck('Ｎｏ．１　ＡＩ'), 'No.1 AI');

  const md = '## 正文\n### 普通标题\n普通正文 [FACT-01]。';
  const g = parseBeatGraph(md);
  const rev = g.nodeMap['BEAT-01'].nodeRev;

  // Forbidden phrase in newHeading (plain)
  const headingPlain = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: rev,
    newHeading: '实现行业第一的 3D 方案',
    newContent: '正常正文内容 [FACT-01]。'
  }]);
  assert.equal(headingPlain.ok, false);
  assert.equal(headingPlain.rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');
  assert.equal(headingPlain.rejected[0].field, 'newHeading');

  // Forbidden phrase in newHeading with ZWSP + soft hyphen + BOM
  const headingObfuscated = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: rev,
    newHeading: '\uFEFF全\u200B面\u00AD领\u200C先',
    newContent: '正常正文内容 [FACT-01]。'
  }]);
  assert.equal(headingObfuscated.ok, false);
  assert.equal(headingObfuscated.rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');
  assert.equal(headingObfuscated.rejected[0].field, 'newHeading');

  // Forbidden phrase in newContent with ZWSP / ZWNJ / ZWJ / soft hyphen / bidi chars
  const contentObfuscated = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: rev,
    newContent: '本次更新带来颠\u200B覆\u200C性\u200D突\u00AD破 [FACT-01]。'
  }]);
  assert.equal(contentObfuscated.ok, false);
  assert.equal(contentObfuscated.rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');
  assert.equal(contentObfuscated.rejected[0].field, 'newContent');

  // Fullwidth NFKC variant check
  const nfkcBypass = applyBeatPatches(md, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: rev,
    newContent: '我们做到了 １００％　guaranteed [FACT-01]。'
  }], { bannedPhrases: ['100% guaranteed'] });
  assert.equal(nfkcBypass.ok, false);
  assert.equal(nfkcBypass.rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');
  assert.equal(nfkcBypass.rejected[0].field, 'newContent');
});

test('Fix 6 (P1): bidirectional BFS blast radius is order-independent across multi-hop and cyclic demo<->asset chains', () => {
  const md = [
    '## 候选标题',
    '1. 总标题',
    '',
    '## 正文',
    '### 第一节',
    '引用 [DEMO-01]。',
    '',
    '### 第二节',
    '引用 [DEMO-02]。',
    '',
    '### 第三节',
    '引用 [ASSET-03]。',
    '',
    '### 第四节（无关段落）',
    '仅引用 [FACT-09]。'
  ].join('\n');

  const g = parseBeatGraph(md);

  // Chain: DEMO-01 <-> ASSET-01 <-> DEMO-02 <-> ASSET-02 <-> DEMO-03 <-> ASSET-03 (plus cycle back to ASSET-01)
  const orderForward = {
    'DEMO-01': ['ASSET-01'],
    'DEMO-02': ['ASSET-01', 'ASSET-02'],
    'DEMO-03': ['ASSET-02', 'ASSET-03', 'ASSET-01']
  };
  const orderReversed = {
    'DEMO-03': ['ASSET-03', 'ASSET-02', 'ASSET-01'],
    'DEMO-02': ['ASSET-02', 'ASSET-01'],
    'DEMO-01': ['ASSET-01']
  };
  const orderScrambled = {
    'DEMO-02': ['ASSET-02', 'ASSET-01'],
    'DEMO-03': ['ASSET-01', 'ASSET-03', 'ASSET-02'],
    'DEMO-01': ['ASSET-01']
  };

  const r1 = computeBlastRadius(g, ['DEMO-01'], { demoToAssets: orderForward });
  const r2 = computeBlastRadius(g, ['DEMO-01'], { demoToAssets: orderReversed });
  const r3 = computeBlastRadius(g, ['DEMO-01'], { demoToAssets: orderScrambled });

  assert.deepEqual(r1, r2, 'forward vs reversed mapping order must produce identical blast radius');
  assert.deepEqual(r1, r3, 'forward vs scrambled mapping order must produce identical blast radius');

  const impactedIds = new Set(r1.impactedNodes.map((n) => n.nodeId));
  assert.ok(impactedIds.has('BEAT-01'));
  assert.ok(impactedIds.has('BEAT-02'));
  assert.ok(impactedIds.has('BEAT-03'));
  assert.ok(impactedIds.has('TITLE-01'), 'transitive ASSET change triggers header consistency');
  assert.equal(impactedIds.has('BEAT-04'), false, 'unrelated BEAT-04 remains preserved');

  // Verify no duplicate triggers on any node
  for (const node of r1.impactedNodes) {
    assert.equal(new Set(node.triggers).size, node.triggers.length);
  }
});

test('Fix 7 (P1): slice-extractor caches beat positions, fullDocChars, and writerPacket lookup maps for O(N) all-beats slicing', () => {
  const N = 400;
  const beats = [];
  const factAtoms = [];
  const demoStoryboard = [];
  for (let i = 1; i <= N; i++) {
    const fid = `FACT-${String(i).padStart(4, '0')}`;
    const did = `DEMO-${String(i).padStart(4, '0')}`;
    beats.push(`### 第 ${i} 节标题\n这是第 ${i} 节首句内容。这是第 ${i} 节尾句，引用 [${fid}][${did}]。`);
    factAtoms.push({ fact_id: fid, claim: `事实 ${i}`, must_keep_boundary: `边界 ${i}` });
    demoStoryboard.push({ demo_id: did, title: `演示 ${i}` });
  }
  const largeMd = `## 候选标题\n1. 长文标题\n\n## 正文\n${beats.join('\n\n')}\n`;
  const writerPacket = {
    fact_atoms: factAtoms,
    demo_storyboard: demoStoryboard,
    decision_lock: { hard_redlines: ['禁止虚构指标'] }
  };

  const g = parseBeatGraph(largeMd);
  const beatNodes = g.nodes.filter((n) => n.kind === 'beat');
  assert.equal(beatNodes.length, N);

  const t0 = performance.now();
  const slices = beatNodes.map((b) => extractMinimalEditSlice(g, b.nodeId, { writerPacket, editInstruction: '微调表达' }));
  const elapsedMs = performance.now() - t0;

  assert.equal(slices.length, N);
  assert.equal(slices[0].prevBridge, null);
  assert.ok(slices[0].nextBridge.includes('第 2 节首句'));
  assert.ok(slices[1].prevBridge.includes('第 1 节尾句'));
  assert.ok(slices[1].nextBridge.includes('第 3 节首句'));
  assert.equal(slices[N - 1].nextBridge, null);
  assert.equal(slices[200].boundFactsCount, 1);
  assert.equal(slices[200].boundDemosCount, 1);
  assert.ok(slices[200].slicePrompt.includes('[FACT-0201]'));
  assert.equal(slices[0].metrics.fullDocChars, slices[N - 1].metrics.fullDocChars);
  assert.ok(elapsedMs < 1500, `Expected O(N) slicing of ${N} beats to be fast, took ${elapsedMs.toFixed(1)}ms`);
});
