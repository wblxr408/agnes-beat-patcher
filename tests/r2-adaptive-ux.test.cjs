'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  parseBeatGraph,
  renderBeatGraph,
  extractAnchors,
  computeBlastRadius,
  extractMinimalEditSlice,
  applyBeatPatches,
  DOCUMENT_PROFILES,
  DocumentProfileRegistry,
  getDocumentProfile,
  registerDocumentProfile,
  listDocumentProfiles,
  detectDocumentProfile,
  PatchFeedbackTracker,
  formatUnifiedDiff
} = require('../src/index.cjs');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'agnes-patch.cjs');

function runCli(args, { input = undefined, cwd = undefined } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    input,
    cwd
  });
}

test('R2-A1: auto structure detection & byte-identical round-trip splicing on English tech blog (H2, H3, and mixed H1-H4)', () => {
  const techBlogH2 = [
    '---',
    'title: Zero-Copy Streaming in Node 22',
    'author: Systems Team',
    '---',
    '',
    '# Zero-Copy Streaming in Node 22',
    '',
    '## Motivation',
    'High-throughput services waste CPU copying buffers across boundaries [FACT-01].',
    'Reducing allocations cuts tail latency noticeably.',
    '',
    '## Ring Buffer Architecture',
    'Each slot tracks producer and consumer indices atomically [REF-01].',
    '```js',
    '## Fake Heading Inside Code Fence',
    'const slot = ring[head & mask];',
    '```',
    '',
    '## Benchmarks',
    'P99 latency dropped from 14ms to 6ms under 50k RPS [FACT-02][FIG-01].'
  ].join('\n');

  const detected = detectDocumentProfile(techBlogH2);
  assert.equal(detected.id, 'generic-markdown');
  assert.equal(detected.headingStructure.mode, 'h2');
  assert.equal(detected.headingStructure.primaryLevel, 2);
  assert.equal(detected.headingStructure.hasDocTitle, true);

  // Calling parseBeatGraph WITHOUT opts.profile automatically works on arbitrary English Markdown
  const g = parseBeatGraph(techBlogH2);
  assert.equal(g.profileId, 'generic-markdown');
  assert.equal(g.headingStructure.mode, 'h2');
  assert.equal(g.nodeMap['TITLE-01'].kind, 'title');
  assert.equal(g.nodeMap['TITLE-01'].content, 'Zero-Copy Streaming in Node 22');
  const secIds = g.nodes.filter((n) => n.kind === 'section').map((n) => n.nodeId);
  assert.deepEqual(secIds, ['SEC-01', 'SEC-02', 'SEC-03']);
  assert.deepEqual(g.nodeMap['SEC-02'].anchors.byPrefix.REF, ['REF-01']);
  assert.deepEqual(g.nodeMap['SEC-03'].anchors.byPrefix.FIG, ['FIG-01']);
  assert.equal(renderBeatGraph(g), techBlogH2, 'English tech blog round-trip must be byte-identical');

  // Surgical splice on SEC-02 preserves frontmatter, title, code fences, and untouched sections byte-identically
  const sec2 = g.nodeMap['SEC-02'];
  const patched = applyBeatPatches(techBlogH2, [{
    nodeId: 'SEC-02',
    expectedNodeRev: sec2.nodeRev,
    newContent: 'Each slot tracks producer and consumer indices via Atomics.load/store [REF-01].'
  }]);
  assert.equal(patched.ok, true);
  assert.equal(patched.profileId, 'generic-markdown');
  const expected = techBlogH2.slice(0, sec2.contentStart)
    + 'Each slot tracks producer and consumer indices via Atomics.load/store [REF-01].'
    + techBlogH2.slice(sec2.contentEnd);
  assert.equal(patched.markdown, expected);

  // Reject unfenced H2/H3 heading injection in generic-markdown
  const badInject = applyBeatPatches(techBlogH2, [{
    nodeId: 'SEC-01',
    expectedNodeRev: g.nodeMap['SEC-01'].nodeRev,
    newContent: 'Intro line.\n## Injected Section\nRogue text'
  }]);
  assert.equal(badInject.ok, false);
  assert.equal(badInject.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');

  // H3-only document detection
  const h3OnlyDoc = [
    '### First Topic',
    'Alpha body [FACT-01].',
    '',
    '### [SEC-09] Second Topic',
    'Beta body [FACT-02].'
  ].join('\n');
  const gH3 = parseBeatGraph(h3OnlyDoc);
  assert.equal(gH3.profileId, 'generic-markdown');
  assert.equal(gH3.headingStructure.mode, 'h3');
  assert.equal(gH3.headingStructure.primaryLevel, 3);
  assert.deepEqual(gH3.nodes.map((n) => n.nodeId), ['SEC-01', 'SEC-09']);
  assert.equal(renderBeatGraph(gH3), h3OnlyDoc);

  // Mixed H1-H4 section tree detection with parentSectionId
  const mixedTree = [
    '# Systems Whitepaper',
    '',
    '## Storage Engine',
    'High-level storage overview.',
    '',
    '### WAL Compaction',
    'Compacts segments asynchronously.',
    '',
    '#### Checksum Verification',
    'CRC32C on every block.'
  ].join('\n');
  const gMixed = parseBeatGraph(mixedTree);
  assert.equal(gMixed.headingStructure.mode, 'mixed-tree');
  assert.deepEqual(gMixed.headingStructure.levels, [2, 3, 4]);
  assert.equal(gMixed.nodeMap['SEC-01'].parentSectionId, null);
  assert.equal(gMixed.nodeMap['SEC-02'].parentSectionId, 'SEC-01');
  assert.equal(gMixed.nodeMap['SEC-03'].parentSectionId, 'SEC-02');
  assert.equal(renderBeatGraph(gMixed), mixedTree);
});

test('R2-A2: prd-spec auto-detection, REQ|API|RISK|KPI anchors, approved Acceptance/SLA locking, ambiguity guardrails, and byte-identical splicing', () => {
  const prdDoc = [
    '# Checkout V2 PRD',
    '',
    '## Functional Requirements',
    '### Idempotent Payment [REQ-01]',
    'Clients must send a unique Idempotency-Key header [REQ-01][API-02].',
    '',
    '## API Design',
    '### POST /v2/charges [API-02]',
    'Returns the cached receipt on replay [API-02][RISK-01].',
    '',
    '## Risks & Mitigations',
    '### Redis Eviction [RISK-01]',
    'Fall back to Postgres unique index on payment_key [RISK-01].',
    '',
    '## Acceptance Criteria & SLA [APPROVED]',
    'P99 latency < 150ms and 99.99% availability [KPI-01].'
  ].join('\n');

  const detected = detectDocumentProfile(prdDoc);
  assert.equal(detected.id, 'prd-spec');

  const g = parseBeatGraph(prdDoc);
  assert.equal(g.profileId, 'prd-spec');
  assert.equal(renderBeatGraph(g), prdDoc, 'PRD round-trip must be byte-identical');
  assert.deepEqual(g.reverseDeps['REQ-01'], ['SEC-02']);
  assert.deepEqual(g.reverseDeps['API-02'], ['SEC-02', 'SEC-04']);
  assert.deepEqual(g.reverseDeps['RISK-01'], ['SEC-04', 'SEC-06']);
  assert.deepEqual(g.reverseDeps['KPI-01'], ['SEC-07']);

  // Approved Acceptance Criteria & SLA section is auto-locked
  assert.equal(g.nodeMap['SEC-07'].humanLocked, true);
  assert.equal(g.nodeMap['SEC-07'].autoLocked, true);

  const lockedAttempt = applyBeatPatches(prdDoc, [{
    nodeId: 'SEC-07',
    expectedNodeRev: g.nodeMap['SEC-07'].nodeRev,
    newContent: 'Relax SLA to 99.0% [KPI-01].'
  }]);
  assert.equal(lockedAttempt.ok, false);
  assert.equal(lockedAttempt.rejected[0].code, 'HUMAN_LOCKED');

  // Ambiguity phrases (待定 / TBD / 大概 / 尽快) emit warnings by default and reject under strictWarnings
  const sec2 = g.nodeMap['SEC-02'];
  const warnPatch = applyBeatPatches(prdDoc, [{
    nodeId: 'SEC-02',
    expectedNodeRev: sec2.nodeRev,
    newContent: '超时时间待定，大概 30 秒后尽快重试，重试上限 T\u200BBD [REQ-01][API-02]。'
  }]);
  assert.equal(warnPatch.ok, true);
  const warnedPhrases = new Set(warnPatch.warnings.map((w) => w.phrase));
  assert.ok(warnedPhrases.has('待定'));
  assert.ok(warnedPhrases.has('大概'));
  assert.ok(warnedPhrases.has('尽快'));
  assert.ok(warnedPhrases.has('TBD'));

  const strictReject = applyBeatPatches(prdDoc, [{
    nodeId: 'SEC-02',
    expectedNodeRev: sec2.nodeRev,
    newContent: 'Retry window is TBD [REQ-01][API-02].'
  }], { strictWarnings: true });
  assert.equal(strictReject.ok, false);
  assert.equal(strictReject.rejected[0].code, 'POLICY_AMBIGUITY_REJECTED');

  // Clean surgical update on SEC-02 passes with zero warnings and byte-identical surrounding text
  const cleanPatch = applyBeatPatches(prdDoc, [{
    nodeId: 'SEC-02',
    expectedNodeRev: sec2.nodeRev,
    newContent: 'Clients must send a UUIDv4 Idempotency-Key header valid for 24h [REQ-01][API-02].'
  }]);
  assert.equal(cleanPatch.ok, true);
  assert.equal(cleanPatch.warnings.length, 0);
  assert.equal(
    cleanPatch.markdown,
    prdDoc.slice(0, sec2.contentStart)
      + 'Clients must send a UUIDv4 Idempotency-Key header valid for 24h [REQ-01][API-02].'
      + prdDoc.slice(sec2.contentEnd)
  );
});

test('R2-A3: xiaohongshu-post auto-detection, HOOK|IMG|TAG anchors, ad-law bans, mobile rhythm guardrails, and byte-identical splicing', () => {
  const xhsDoc = [
    '# 3步搞定桌面灯光布置 [HOOK-01]',
    '',
    '## 封面图',
    '左右对比图：调灯前后屏幕反光对比 [IMG-01]',
    '',
    '## 痛点开场',
    '买完屏幕挂灯还是觉得刺眼？问题多半出在摆放角度 [HOOK-01]。',
    '',
    '## 实操 3 步',
    '1. 挂灯偏前 15 度避免直射屏幕 [FACT-01][IMG-02]。',
    '2. 桌面色温调到 4000K 更耐看。',
    '',
    '#桌面改造 #灯光布置 #效率工具 [TAG-01]'
  ].join('\n');

  const detected = detectDocumentProfile(xhsDoc);
  assert.equal(detected.id, 'xiaohongshu-post');

  const g = parseBeatGraph(xhsDoc);
  assert.equal(g.profileId, 'xiaohongshu-post');
  assert.equal(renderBeatGraph(g), xhsDoc, 'Xiaohongshu round-trip must be byte-identical');
  assert.equal(g.nodeMap['TITLE-01'].kind, 'title');
  assert.equal(g.nodeMap['COVER'].kind, 'cover');
  assert.equal(g.nodeMap['TAGS'].kind, 'tags');
  assert.deepEqual(g.nodeMap['TITLE-01'].anchors.byPrefix.HOOK, ['HOOK-01']);
  assert.deepEqual(g.nodeMap['COVER'].anchors.byPrefix.IMG, ['IMG-01']);
  assert.deepEqual(g.nodeMap['TAGS'].anchors.byPrefix.TAG, ['TAG-01']);

  // Banned ad-law absolute words (including ZWSP obfuscation) must be rejected
  for (const badWord of ['全网最低', '100%有效', '第\u200B一\u200C品\u200D牌']) {
    const res = applyBeatPatches(xhsDoc, [{
      nodeId: 'SEC-01',
      expectedNodeRev: g.nodeMap['SEC-01'].nodeRev,
      newContent: `这款挂灯做到${badWord}，直接闭眼冲 [HOOK-01]。`
    }]);
    assert.equal(res.ok, false, `Expected rejection for banned ad-law phrase "${badWord}"`);
    assert.equal(res.rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');
  }

  // Concise mobile rhythm guardrail rejects wall-of-text (>320 chars in one paragraph)
  const wallOfText = '这是一段超长不换行的移动端压迫感测试文案，'.repeat(20) + '[HOOK-01]。';
  const rhythmFail = applyBeatPatches(xhsDoc, [{
    nodeId: 'SEC-01',
    expectedNodeRev: g.nodeMap['SEC-01'].nodeRev,
    newContent: wallOfText
  }]);
  assert.equal(rhythmFail.ok, false);
  assert.equal(rhythmFail.rejected[0].code, 'DELTA_RHYTHM_VIOLATION');

  // Surgical edit on SEC-02 preserves TITLE, COVER, SEC-01, and trailing TAGS byte-identically
  const sec2 = g.nodeMap['SEC-02'];
  const okPatch = applyBeatPatches(xhsDoc, [{
    nodeId: 'SEC-02',
    expectedNodeRev: sec2.nodeRev,
    newContent: '1. 挂灯偏前 15 度避免反光 [FACT-01][IMG-02]。\n2. 夜间色温建议 3800K-4000K。'
  }]);
  assert.equal(okPatch.ok, true);
  assert.ok(okPatch.markdown.endsWith('#桌面改造 #灯光布置 #效率工具 [TAG-01]'));
  assert.equal(
    okPatch.markdown,
    xhsDoc.slice(0, sec2.contentStart)
      + '1. 挂灯偏前 15 度避免反光 [FACT-01][IMG-02]。\n2. 夜间色温建议 3800K-4000K。'
      + xhsDoc.slice(sec2.contentEnd)
  );
});

test('R2-A4: feishu-doc auto-detection, DEC|OWNER|ACTION anchors, and byte-identical callout & checklist preservation', () => {
  const feishuDoc = [
    '# Q3 核心服务灰度发布 SOP',
    '',
    '> [!IMPORTANT]',
    '> 灰度放量前必须确认回滚脚本已验证 [DEC-01]。',
    '',
    '## 决策记录',
    ':::callout',
    '### 内部提示标题不应拆分节点',
    '灰度窗口固定在每周二 14:00-16:00 [DEC-01][OWNER-01]。',
    ':::',
    '',
    '## 行动项清单',
    '- [ ] @Alice 完成压测与回滚预案演练 [ACTION-01][OWNER-01]',
    '- [x] @Bob 核对告警阈值与值班表 [ACTION-02][FACT-01]',
    '',
    '## 回顾与复盘',
    '上周发布零回滚，平均耗时 18 分钟 [FACT-02]。'
  ].join('\n');

  const detected = detectDocumentProfile(feishuDoc);
  assert.equal(detected.id, 'feishu-doc');

  const g = parseBeatGraph(feishuDoc);
  assert.equal(g.profileId, 'feishu-doc');
  assert.equal(renderBeatGraph(g), feishuDoc, 'Feishu SOP round-trip must preserve callouts & checklists byte-identically');
  assert.deepEqual(g.reverseDeps['DEC-01'], ['SEC-01', 'SEC-02']);
  assert.deepEqual(g.reverseDeps['ACTION-01'], ['SEC-03']);
  assert.deepEqual(g.reverseDeps['OWNER-01'], ['SEC-02', 'SEC-03']);
  // Heading inside :::callout ... ::: must NOT split SEC-02
  assert.equal(g.nodes.filter((n) => n.kind === 'section').length, 4);

  // Surgical edit on SEC-04 preserves > [!IMPORTANT], :::callout, and checklists byte-identically
  const sec4 = g.nodeMap['SEC-04'];
  const patched = applyBeatPatches(feishuDoc, [{
    nodeId: 'SEC-04',
    expectedNodeRev: sec4.nodeRev,
    newContent: '本周发布零回滚，平均耗时降至 14 分钟 [FACT-02]。'
  }]);
  assert.equal(patched.ok, true);
  assert.ok(patched.markdown.includes('> [!IMPORTANT]\n> 灰度放量前必须确认回滚脚本已验证 [DEC-01]。'));
  assert.ok(patched.markdown.includes(':::callout\n### 内部提示标题不应拆分节点\n'));
  assert.ok(patched.markdown.includes('- [ ] @Alice 完成压测与回滚预案演练 [ACTION-01][OWNER-01]'));
  assert.ok(patched.markdown.includes('- [x] @Bob 核对告警阈值与值班表 [ACTION-02][FACT-01]'));
  assert.equal(
    patched.markdown,
    feishuDoc.slice(0, sec4.contentStart)
      + '本周发布零回滚，平均耗时降至 14 分钟 [FACT-02]。'
      + feishuDoc.slice(sec4.contentEnd)
  );

  // Unclosed :::callout injection is rejected cleanly
  const badCallout = applyBeatPatches(feishuDoc, [{
    nodeId: 'SEC-04',
    expectedNodeRev: sec4.nodeRev,
    newContent: ':::callout\n未闭合的 callout 块 [FACT-02]。'
  }]);
  assert.equal(badCallout.ok, false);
  assert.equal(badCallout.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
});

test('R2-A5: pluggable DocumentProfileRegistry supports custom profiles & dynamic extractAnchors with zero core changes', () => {
  assert.ok(DOCUMENT_PROFILES['wechat-draft']);
  assert.ok(DOCUMENT_PROFILES['generic-markdown']);
  assert.ok(DOCUMENT_PROFILES['prd-spec']);
  assert.ok(DOCUMENT_PROFILES['xiaohongshu-post']);
  assert.ok(DOCUMENT_PROFILES['feishu-doc']);
  assert.ok(listDocumentProfiles().length >= 5);

  const customRegistry = new DocumentProfileRegistry();
  customRegistry.register({
    id: 'incident-postmortem',
    name: 'Incident Postmortem',
    description: 'SEV incident review with INC|ROOT|MIT anchors',
    anchorPrefixes: ['INC', 'ROOT', 'MIT', 'FACT'],
    bannedPhrases: ['人为低级失误'],
    detect: (md) => (/\[INC-\d+\]/.test(md) ? 20 : 0)
  });

  const postmortemMd = [
    '# SEV-1 Gateway Timeout Postmortem',
    '',
    '## Root Cause',
    'Connection pool exhaustion triggered cascade timeouts [INC-01][ROOT-01].',
    '',
    '## Mitigations',
    'Added bounded retry budget [MIT-01].'
  ].join('\n');

  const detected = customRegistry.detect(postmortemMd);
  assert.equal(detected.id, 'incident-postmortem');

  // Register globally and verify parseBeatGraph + extractAnchors + applyBeatPatches
  registerDocumentProfile({
    id: 'r2-test-postmortem',
    name: 'Test Postmortem',
    anchorPrefixes: ['INC', 'ROOT', 'MIT'],
    bannedPhrases: ['背锅']
  });
  assert.equal(getDocumentProfile('r2-test-postmortem').id, 'r2-test-postmortem');

  const g = parseBeatGraph(postmortemMd, { profile: 'r2-test-postmortem' });
  assert.deepEqual(g.nodeMap['SEC-01'].anchors.byPrefix.INC, ['INC-01']);
  assert.deepEqual(g.nodeMap['SEC-01'].anchors.byPrefix.ROOT, ['ROOT-01']);
  assert.deepEqual(g.nodeMap['SEC-02'].anchors.byPrefix.MIT, ['MIT-01']);

  const customAnchors = extractAnchors('See [REQ-01], [API-02], `[REQ-99]`, and [FACT-03].', {
    anchorPrefixes: ['REQ', 'API', 'FACT']
  });
  assert.deepEqual(customAnchors.byPrefix.REQ, ['REQ-01']);
  assert.deepEqual(customAnchors.byPrefix.API, ['API-02']);
  assert.deepEqual(customAnchors.facts, ['FACT-03']);
  assert.deepEqual(customAnchors.all, ['REQ-01', 'API-02', 'FACT-03']);
});

test('R2-A6: generic multi-hop BFS blast radius propagates deterministically across REQ -> API -> KPI / TEST namespaces', () => {
  const prdMd = [
    '# Billing Engine PRD',
    '',
    '## Requirement Spec',
    'Support multi-currency invoicing [REQ-01].',
    '',
    '## API Contract',
    'Expose POST /invoices with currency field [API-02].',
    '',
    '## Service KPIs',
    'Invoice settlement P99 under 300ms [KPI-01].',
    '',
    '## Unrelated Appendix',
    'Historical migration notes [FACT-09].'
  ].join('\n');

  const g = parseBeatGraph(prdMd);
  assert.equal(g.profileId, 'prd-spec');

  const relationForward = {
    'REQ-01': ['API-02'],
    'API-02': ['KPI-01', 'TEST-03']
  };
  const relationReversed = {
    'API-02': ['TEST-03', 'KPI-01'],
    'REQ-01': ['API-02']
  };

  const b1 = computeBlastRadius(g, ['REQ-01'], { relationMap: relationForward });
  const b2 = computeBlastRadius(g, ['REQ-01'], { relationMap: relationReversed });
  assert.deepEqual(b1, b2, 'Multi-hop relationMap BFS must be order-independent');

  assert.deepEqual(b1.changedRefs, ['REQ-01', 'API-02', 'KPI-01', 'TEST-03']);
  const impactedIds = new Set(b1.impactedNodes.map((n) => n.nodeId));
  assert.ok(impactedIds.has('TITLE-01'), 'REQ/KPI hero change triggers header consistency check');
  assert.ok(impactedIds.has('SEC-01'), 'SEC-01 cites REQ-01');
  assert.ok(impactedIds.has('SEC-02'), 'SEC-02 cites API-02');
  assert.ok(impactedIds.has('SEC-03'), 'SEC-03 cites KPI-01 via 2-hop REQ-01 -> API-02 -> KPI-01');
  assert.equal(impactedIds.has('SEC-04'), false, 'Unrelated SEC-04 stays preserved');

  // Directed mode propagates strictly forward (KPI-01 does NOT back-propagate to REQ-01)
  const directedFromKpi = computeBlastRadius(g, ['KPI-01'], {
    relationMap: relationForward,
    directed: true
  });
  assert.deepEqual(directedFromKpi.changedRefs, ['KPI-01']);
  const directedIds = new Set(directedFromKpi.impactedNodes.map((n) => n.nodeId));
  assert.ok(directedIds.has('SEC-03'));
  assert.equal(directedIds.has('SEC-01'), false);
  assert.equal(directedIds.has('SEC-02'), false);
});

test('R2-A7: PatchFeedbackTracker dynamically expands bridge context (1 -> 2 -> 3) with rejection guidance and smoothly shrinks back to 1 on clean successes', () => {
  const md = [
    '## 正文',
    '### 第一节 背景',
    '背景第一句交代业务起因。背景第二句说明现有流程瓶颈。背景第三句引出实测需求 [FACT-01]。',
    '',
    '### 第二节 核心实测',
    '当前实测段落正文 [FACT-02]。',
    '',
    '### 第三节 结果总结',
    '结果第一句给出通过率数据。结果第二句说明失败边界。结果第三句总结适用团队 [FACT-03]。'
  ].join('\n');

  const g0 = parseBeatGraph(md);
  const tracker = new PatchFeedbackTracker();

  // Baseline: minimal 1-sentence bridge, zero guidance
  const slice0 = extractMinimalEditSlice(g0, 'BEAT-02', { feedbackTracker: tracker });
  assert.equal(slice0.bridgeSentences, 1);
  assert.equal(slice0.rejectionGuidance.length, 0);
  assert.equal(slice0.prevBridge.includes('背景第三句'), true);
  assert.equal(slice0.prevBridge.includes('背景第二句'), false);
  assert.equal(slice0.nextBridge.includes('结果第一句'), true);
  assert.equal(slice0.nextBridge.includes('结果第二句'), false);

  // Failure 1: CAS_CONFLICT -> bridge expands 1 -> 2, conflict guidance attached
  const staleRes = applyBeatPatches(md, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: 'stale_rev_000000',
    newContent: '陈旧写入尝试 [FACT-02]。'
  }]);
  assert.equal(staleRes.ok, false);
  tracker.recordPatchResult('BEAT-02', staleRes);

  const slice1 = extractMinimalEditSlice(g0, 'BEAT-02', { feedbackTracker: tracker });
  assert.equal(slice1.bridgeSentences, 2);
  assert.equal(slice1.adaptation.conflictCount, 1);
  assert.equal(slice1.prevBridge.includes('背景第二句'), true);
  assert.equal(slice1.prevBridge.includes('背景第三句'), true);
  assert.equal(slice1.prevBridge.includes('背景第一句'), false);
  assert.equal(slice1.nextBridge.includes('结果第一句'), true);
  assert.equal(slice1.nextBridge.includes('结果第二句'), true);
  assert.equal(slice1.nextBridge.includes('结果第三句'), false);
  assert.ok(slice1.slicePrompt.includes('CAS_CONFLICT'));

  // Failure 2: DELTA_FORBIDDEN_PHRASE -> bridge expands 2 -> 3 (max), both guidance items present
  const banRes = applyBeatPatches(md, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: g0.nodeMap['BEAT-02'].nodeRev,
    newContent: '本方案做到行业第一与全面领先 [FACT-02]。'
  }], { feedbackTracker: tracker });
  assert.equal(banRes.ok, false);

  const slice2 = extractMinimalEditSlice(g0, 'BEAT-02', { feedbackTracker: tracker });
  assert.equal(slice2.bridgeSentences, 3);
  assert.equal(slice2.adaptation.policyRejectionCount, 1);
  assert.equal(slice2.prevBridge.includes('背景第一句'), true);
  assert.equal(slice2.prevBridge.includes('背景第二句'), true);
  assert.equal(slice2.prevBridge.includes('背景第三句'), true);
  assert.equal(slice2.nextBridge.includes('结果第一句'), true);
  assert.equal(slice2.nextBridge.includes('结果第二句'), true);
  assert.equal(slice2.nextBridge.includes('结果第三句'), true);
  assert.ok(slice2.slicePrompt.includes('DELTA_FORBIDDEN_PHRASE'));

  // Failure 3: remains capped at 3 sentences
  tracker.recordPatchResult('BEAT-02', { ok: false, code: 'CAS_CONFLICT', detail: '再次并发冲突' });
  assert.equal(tracker.getSliceConfig('BEAT-02').bridgeSentences, 3);

  // Success 1: smoothly shrinks 3 -> 2 and clears resolved rejection guidance
  const ok1 = applyBeatPatches(md, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: g0.nodeMap['BEAT-02'].nodeRev,
    newContent: '更新后的客观实测段落，耗时 82 秒 [FACT-02]。'
  }], { feedbackTracker: tracker });
  assert.equal(ok1.ok, true);

  const g1 = parseBeatGraph(ok1.markdown);
  const sliceAfter1 = extractMinimalEditSlice(g1, 'BEAT-02', { feedbackTracker: tracker });
  assert.equal(sliceAfter1.bridgeSentences, 2);
  assert.equal(sliceAfter1.rejectionGuidance.length, 0);

  // Success 2: smoothly shrinks 2 -> 1 (minimal)
  const ok2 = applyBeatPatches(ok1.markdown, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: g1.nodeMap['BEAT-02'].nodeRev,
    newContent: '二次精修后的客观实测段落，耗时 82 秒 [FACT-02]。'
  }], { feedbackTracker: tracker });
  assert.equal(ok2.ok, true);

  const g2 = parseBeatGraph(ok2.markdown);
  const sliceAfter2 = extractMinimalEditSlice(g2, 'BEAT-02', { feedbackTracker: tracker });
  assert.equal(sliceAfter2.bridgeSentences, 1);
  assert.equal(sliceAfter2.prevBridge.includes('背景第二句'), false);
  assert.equal(sliceAfter2.prevBridge.includes('背景第三句'), true);
});

test('R2-B1: formatUnifiedDiff generates standard GNU unified diffs for replacements, multi-hunks, and identical inputs', () => {
  assert.equal(formatUnifiedDiff('same\nline\n', 'same\nline\n', 'a.md'), '');

  const before = [
    'line 1',
    'line 2',
    'line 3 old',
    'line 4',
    'line 5',
    'line 6',
    'line 7',
    'line 8',
    'line 9',
    'line 10',
    'line 11 old',
    'line 12'
  ].join('\n') + '\n';

  const after = [
    'line 1',
    'line 2',
    'line 3 new',
    'line 3b added',
    'line 4',
    'line 5',
    'line 6',
    'line 7',
    'line 8',
    'line 9',
    'line 10',
    'line 11 new',
    'line 12'
  ].join('\n') + '\n';

  const diff = formatUnifiedDiff(before, after, 'docs/draft.md');
  assert.ok(diff.startsWith('--- a/docs/draft.md\n+++ b/docs/draft.md\n'));
  const hunkHeaders = diff.match(/^@@ -\d+,\d+ \+\d+,\d+ @@$/gm) || [];
  assert.equal(hunkHeaders.length, 2, 'distant edits must emit 2 separate hunks');
  assert.ok(diff.includes('-line 3 old\n+line 3 new\n+line 3b added\n'));
  assert.ok(diff.includes('-line 11 old\n+line 11 new\n'));
});

test('R2-B2: CLI overhaul via spawnSync (profiles, apply --dry-run --diff, --write, stdin "-", --json, and exit codes 1/2/3/4)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-patch-cli-'));
  try {
    const draftPath = path.join(tmpDir, 'blog.md');
    const patchesPath = path.join(tmpDir, 'patches.json');

    const blogMd = [
      '# Edge Runtime Notes',
      '',
      '## Cold Start',
      'Baseline isolate boot takes 9ms [FACT-01].',
      '',
      '## Memory Footprint',
      'Heap starts at 12MB [FACT-02].'
    ].join('\n') + '\n';

    fs.writeFileSync(draftPath, blogMd, 'utf8');
    const g = parseBeatGraph(blogMd);
    const sec1Rev = g.nodeMap['SEC-01'].nodeRev;
    const sec2Rev = g.nodeMap['SEC-02'].nodeRev;

    // 1. `profiles` subcommand (human + --json)
    const profHuman = runCli(['profiles']);
    assert.equal(profHuman.status, 0);
    assert.ok(profHuman.stdout.includes('wechat-draft'));
    assert.ok(profHuman.stdout.includes('generic-markdown'));
    assert.ok(profHuman.stdout.includes('prd-spec'));
    assert.ok(profHuman.stdout.includes('xiaohongshu-post'));
    assert.ok(profHuman.stdout.includes('feishu-doc'));

    const profJson = runCli(['profiles', '--json']);
    assert.equal(profJson.status, 0);
    const parsedProfiles = JSON.parse(profJson.stdout);
    assert.ok(parsedProfiles.profiles.some((p) => p.id === 'prd-spec'));

    // 2. `apply --dry-run --diff` (exit 0, prints unified diff, leaves file untouched on disk)
    fs.writeFileSync(patchesPath, JSON.stringify([{
      nodeId: 'SEC-01',
      expectedNodeRev: sec1Rev,
      newContent: 'Optimized isolate boot takes 4ms [FACT-01].'
    }], null, 2), 'utf8');

    const dryRun = runCli(['apply', draftPath, '--patches', patchesPath, '--dry-run', '--diff', '--profile', 'auto']);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.ok(dryRun.stdout.includes('[DRY-RUN]'));
    assert.ok(dryRun.stdout.includes('--- a/blog.md'));
    assert.ok(dryRun.stdout.includes('-Baseline isolate boot takes 9ms [FACT-01].'));
    assert.ok(dryRun.stdout.includes('+Optimized isolate boot takes 4ms [FACT-01].'));
    assert.equal(fs.readFileSync(draftPath, 'utf8'), blogMd, '--dry-run must NOT modify file on disk');

    // 3. `apply --write --json` (exit 0, mutates file on disk surgically)
    const writeRun = runCli(['apply', draftPath, '--patches', patchesPath, '--write', '--diff', '--json']);
    assert.equal(writeRun.status, 0, writeRun.stderr);
    const writePayload = JSON.parse(writeRun.stdout);
    assert.equal(writePayload.ok, true);
    assert.equal(writePayload.written, true);
    assert.equal(writePayload.profileId, 'generic-markdown');
    assert.ok(writePayload.diff.includes('+Optimized isolate boot takes 4ms [FACT-01].'));
    assert.ok(fs.readFileSync(draftPath, 'utf8').includes('Optimized isolate boot takes 4ms [FACT-01].'));

    // 4. Stdin "-" for `<draft.md>` with patches file
    const stdinDocRun = runCli(['apply', '-', '--patches', patchesPath, '--dry-run', '--diff'], {
      input: blogMd
    });
    assert.equal(stdinDocRun.status, 0, stdinDocRun.stderr);
    assert.ok(stdinDocRun.stdout.includes('--- a/stdin.md'));
    assert.ok(stdinDocRun.stdout.includes('+Optimized isolate boot takes 4ms [FACT-01].'));

    // 5. Stdin "-" for `--patches -` with file on disk
    const stdinPatchesPayload = JSON.stringify([{
      nodeId: 'SEC-02',
      expectedNodeRev: sec2Rev,
      newContent: 'Heap starts at 9MB after snapshot tuning [FACT-02].'
    }]);
    const stdinPatchRun = runCli(['apply', draftPath, '--patches', '-', '--dry-run', '--json'], {
      input: stdinPatchesPayload
    });
    assert.equal(stdinPatchRun.status, 0, stdinPatchRun.stderr);
    const stdinPatchJson = JSON.parse(stdinPatchRun.stdout);
    assert.equal(stdinPatchJson.ok, true);
    assert.equal(stdinPatchJson.applied[0].nodeId, 'SEC-02');
    assert.ok(stdinPatchJson.diff.includes('+Heap starts at 9MB after snapshot tuning [FACT-02].'));

    // 6. Exit code 3: CAS_CONFLICT (re-applying old sec1Rev after writeRun updated SEC-01!)
    const casConflict = runCli(['apply', draftPath, '--patches', patchesPath, '--json']);
    assert.equal(casConflict.status, 3);
    const casJson = JSON.parse(casConflict.stdout);
    assert.equal(casJson.ok, false);
    assert.equal(casJson.rejected[0].code, 'CAS_CONFLICT');

    // 7. Exit code 4: HUMAN_LOCKED via --lock
    const lockedRun = runCli([
      'apply', draftPath,
      '--patches', '-',
      '--lock', 'SEC-02',
      '--json'
    ], { input: stdinPatchesPayload });
    assert.equal(lockedRun.status, 4);
    const lockedJson = JSON.parse(lockedRun.stdout);
    assert.equal(lockedJson.ok, false);
    assert.equal(lockedJson.rejected[0].code, 'HUMAN_LOCKED');

    // 8. Exit code 4: structural boundary violation
    const structRun = runCli(['apply', draftPath, '--patches', '-', '--json'], {
      input: JSON.stringify([{
        nodeId: 'SEC-02',
        expectedNodeRev: sec2Rev,
        newContent: 'Valid line\n## Injected Heading\nBad content'
      }])
    });
    assert.equal(structRun.status, 4);
    assert.equal(JSON.parse(structRun.stdout).rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');

    // 9. Exit code 2: usage / invalid args / unknown profile / both stdin "-"
    assert.equal(runCli(['apply', draftPath]).status, 2);
    assert.equal(runCli(['apply', '-', '--patches', '-']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--profile', 'nonexistent']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', '-', '--bogus-flag'], { input: '[]' }).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', '-'], { input: '{not-json' }).status, 2);

    // 10. Exit code 1: missing input file (I/O error)
    assert.equal(runCli(['apply', path.join(tmpDir, 'does-not-exist.md'), '--patches', patchesPath]).status, 1);

    // 11. Exit code 4: policy forbidden phrase rejection on WeChat draft via CLI
    const wechatPath = path.join(tmpDir, 'wechat.md');
    const wechatMd = '## 正文\n### 第一节\n客观实测内容 [FACT-01]。\n';
    fs.writeFileSync(wechatPath, wechatMd, 'utf8');
    const wg = parseBeatGraph(wechatMd);
    const banCliRun = runCli(['apply', wechatPath, '--patches', '-', '--json'], {
      input: JSON.stringify([{
        nodeId: 'BEAT-01',
        expectedNodeRev: wg.nodeMap['BEAT-01'].nodeRev,
        newContent: '我们做到了行业第一 [FACT-01]。'
      }])
    });
    assert.equal(banCliRun.status, 4);
    assert.equal(JSON.parse(banCliRun.stdout).rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');

    // 12. CLI `graph`, `blast --relations`, and `slice --bridge` subcommands
    const graphHuman = runCli(['graph', draftPath]);
    assert.equal(graphHuman.status, 0);
    assert.ok(graphHuman.stdout.includes('profile=generic-markdown'));
    assert.ok(graphHuman.stdout.includes('SEC-01'));

    const relPath = path.join(tmpDir, 'relations.json');
    fs.writeFileSync(relPath, JSON.stringify({ 'FACT-01': ['FACT-02'] }), 'utf8');
    const blastJson = runCli(['blast', draftPath, 'FACT-01', '--relations', relPath, '--json']);
    assert.equal(blastJson.status, 0);
    const blastData = JSON.parse(blastJson.stdout);
    assert.deepEqual(blastData.changedRefs, ['FACT-01', 'FACT-02']);

    const sliceJson = runCli(['slice', draftPath, 'SEC-02', '--bridge', '2', '--instruction', 'Tighten wording', '--json']);
    assert.equal(sliceJson.status, 0);
    const sliceData = JSON.parse(sliceJson.stdout);
    assert.equal(sliceData.bridgeSentences, 2);
    assert.ok(sliceData.slicePrompt.includes('Tighten wording'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
