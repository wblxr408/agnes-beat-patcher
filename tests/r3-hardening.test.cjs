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
  extractMinimalEditSlice,
  applyBeatPatches,
  detectDocumentProfile,
  PatchFeedbackTracker
} = require('../src/index.cjs');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'agnes-patch.cjs');

function runCli(args, { input = undefined, cwd = undefined } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    input,
    cwd
  });
}

test('R3-Fix 1 (P1): lone #release hashtag never hijacks PRDs or unlocks approved sections, while genuine XHS posts still auto-detect', () => {
  // 1. Exact regression: # PRD + ## Acceptance Criteria [Approved] + trailing #release
  const prdWithReleaseTag = [
    '# PRD',
    '',
    '## Acceptance Criteria [Approved]',
    'P99 latency must stay under 150ms with 99.99% availability.',
    '',
    '## Release Notes',
    'Shipping v2.4 rollout checklist.',
    '',
    '#release'
  ].join('\n');

  const detected = detectDocumentProfile(prdWithReleaseTag);
  assert.equal(detected.profileId, 'prd-spec', `Expected prd-spec, got ${detected.profileId} (scores=${JSON.stringify(detected.scores)})`);
  assert.ok(detected.scores['prd-spec'] > detected.scores['xiaohongshu-post']);
  assert.ok(detected.scores['xiaohongshu-post'] <= 2, `Lone #release should score weak evidence (<=2), got ${detected.scores['xiaohongshu-post']}`);

  const g = parseBeatGraph(prdWithReleaseTag);
  assert.equal(g.profileId, 'prd-spec');
  assert.equal(g.nodeMap['SEC-01'].humanLocked, true, 'Approved Acceptance Criteria MUST remain locked');
  assert.equal(g.nodeMap['SEC-01'].autoLocked, true);
  assert.equal(renderBeatGraph(g), prdWithReleaseTag);

  const lockedAttempt = applyBeatPatches(prdWithReleaseTag, [{
    nodeId: 'SEC-01',
    expectedNodeRev: g.nodeMap['SEC-01'].nodeRev,
    newContent: 'Relax latency SLA to 500ms.'
  }]);
  assert.equal(lockedAttempt.ok, false);
  assert.equal(lockedAttempt.rejected[0].code, 'HUMAN_LOCKED');

  // 2. # PRD + ## SLA [Approved] + trailing #release
  const prdSlaWithTag = [
    '# PRD',
    '',
    '## SLA [Approved]',
    '99.99% monthly uptime.',
    '',
    '#release'
  ].join('\n');
  const gSla = parseBeatGraph(prdSlaWithTag);
  assert.equal(gSla.profileId, 'prd-spec');
  assert.equal(gSla.nodeMap['SEC-01'].humanLocked, true);
  assert.equal(gSla.nodeMap['SEC-01'].autoLocked, true);

  // 3. Standalone approved H1 + trailing #release (zero PRD anchors), including "Service Level"
  for (const h1Title of ['# Acceptance Criteria [Approved]', '# Service Level [Approved]']) {
    const standaloneApprovedH1 = [
      h1Title,
      '',
      'All API calls must complete within 150ms P99.',
      '',
      '#release'
    ].join('\n');
    const gStandalone = parseBeatGraph(standaloneApprovedH1);
    assert.equal(gStandalone.profileId, 'prd-spec');
    assert.equal(gStandalone.nodeMap['TITLE-01'], undefined, 'Standalone approved H1 must remain a locked section');
    assert.equal(gStandalone.nodes.length, 1);
    assert.equal(gStandalone.nodes[0].humanLocked, true);
    assert.equal(gStandalone.nodes[0].autoLocked, true);
  }

  // 4. Appending a lone #release to an unlocked PRD section stays prd-spec and does NOT unlock SEC-01
  const prdBeforeTag = [
    '# PRD',
    '',
    '## Acceptance Criteria [Approved]',
    'P99 < 150ms.',
    '',
    '## Notes',
    'Initial release notes.'
  ].join('\n');
  const gBefore = parseBeatGraph(prdBeforeTag);
  assert.equal(gBefore.profileId, 'prd-spec');
  const addReleaseTag = applyBeatPatches(prdBeforeTag, [{
    nodeId: 'SEC-02',
    expectedNodeRev: gBefore.nodeMap['SEC-02'].nodeRev,
    newContent: 'Initial release notes.\n\n#release'
  }]);
  assert.equal(addReleaseTag.ok, true);
  assert.equal(addReleaseTag.profileId, 'prd-spec');
  const gAfter = parseBeatGraph(addReleaseTag.markdown);
  assert.equal(gAfter.profileId, 'prd-spec');
  assert.equal(gAfter.docRev, addReleaseTag.docRev);
  assert.equal(gAfter.nodeMap['SEC-01'].humanLocked, true);
  assert.equal(gAfter.nodeMap['SEC-01'].autoLocked, true);

  // 5. Generic Markdown with a lone trailing #release stays generic-markdown (not hijacked by XHS)
  const genericWithRelease = '# Changelog\n\n## v1.0\nInitial release notes.\n\n#release\n';
  assert.equal(detectDocumentProfile(genericWithRelease).profileId, 'generic-markdown');

  // 6. Genuine Xiaohongshu posts (>=2 hashtags, XHS anchors, or XHS structure markers) still detect as xiaohongshu-post
  assert.equal(detectDocumentProfile('桌面布光实测分享。\n\n#桌面改造 #灯光布置').profileId, 'xiaohongshu-post');
  assert.equal(detectDocumentProfile('桌面布光实测 [HOOK-01]。\n\n#桌面改造').profileId, 'xiaohongshu-post');
  assert.equal(detectDocumentProfile('## 封面图\n前后对比实拍\n\n正文内容。\n\n#桌面改造').profileId, 'xiaohongshu-post');
});

test('R3-Fix 2 (P1): automatic profile drift is always verified even when no nodes are locked', () => {
  // 1. Unlocked generic-markdown doc drifting to xiaohongshu-post via multiple hashtags (#tag1 #tag2)
  const unlockedGeneric = [
    '# Weekly Engineering Notes',
    '',
    '## Summary',
    'Completed migration to zero-copy parser.'
  ].join('\n');

  const gGeneric = parseBeatGraph(unlockedGeneric);
  assert.equal(gGeneric.profileId, 'generic-markdown');
  assert.equal(gGeneric.nodes.every((n) => !n.humanLocked), true, 'Document has zero locked nodes');

  const driftGenericOmitted = applyBeatPatches(unlockedGeneric, [{
    nodeId: 'SEC-01',
    expectedNodeRev: gGeneric.nodeMap['SEC-01'].nodeRev,
    newContent: 'Completed migration to zero-copy parser.\n\n#engineering #release'
  }]);
  assert.equal(driftGenericOmitted.ok, false, 'Unlocked generic doc drift changing docRev/nodes must be rejected');
  assert.equal(driftGenericOmitted.rejected[0].code, 'PROFILE_DRIFT_DETECTED');
  assert.equal(driftGenericOmitted.rejected[0].beforeProfileId, 'generic-markdown');
  assert.equal(driftGenericOmitted.rejected[0].afterProfileId, 'xiaohongshu-post');
  assert.notEqual(driftGenericOmitted.rejected[0].beforeDocRev, driftGenericOmitted.rejected[0].afterDocRev);
  assert.equal(driftGenericOmitted.markdown, unlockedGeneric, 'Must roll back atomically');

  // Same check with explicit profile: 'auto'
  const driftGenericAuto = applyBeatPatches(unlockedGeneric, [{
    nodeId: 'SEC-01',
    expectedNodeRev: gGeneric.nodeMap['SEC-01'].nodeRev,
    newContent: 'Completed migration to zero-copy parser.\n\n#engineering #release'
  }], { profile: 'auto' });
  assert.equal(driftGenericAuto.ok, false);
  assert.equal(driftGenericAuto.rejected[0].code, 'PROFILE_DRIFT_DETECTED');
  assert.equal(driftGenericAuto.markdown, unlockedGeneric);

  // 2. Unlocked wechat-draft doc drifting to xiaohongshu-post (node IDs BEAT-01 -> SEC-01 + TAGS)
  const unlockedWechat = [
    '## 正文',
    '### 第一节 实测记录',
    '原始客观实测内容 [FACT-01]。'
  ].join('\n');
  const gWechat = parseBeatGraph(unlockedWechat);
  assert.equal(gWechat.profileId, 'wechat-draft');
  assert.equal(gWechat.nodes.every((n) => !n.humanLocked), true);

  const driftWechat = applyBeatPatches(unlockedWechat, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: gWechat.nodeMap['BEAT-01'].nodeRev,
    newContent: '注入小红书结构 [HOOK-01][IMG-01]\n#好物推荐 #桌面改造'
  }]);
  assert.equal(driftWechat.ok, false);
  assert.equal(driftWechat.rejected[0].code, 'PROFILE_DRIFT_DETECTED');
  assert.equal(driftWechat.rejected[0].beforeProfileId, 'wechat-draft');
  assert.equal(driftWechat.rejected[0].afterProfileId, 'xiaohongshu-post');
  assert.equal(driftWechat.markdown, unlockedWechat);

  // 3. Unlocked generic-markdown doc drifting to prd-spec and unexpectedly flipping autoLock state
  const genericWithApprovedHeading = [
    '# Draft Notes',
    '',
    '## Acceptance Criteria [Approved]',
    'Initial draft criteria.'
  ].join('\n');
  const gGenericAppr = parseBeatGraph(genericWithApprovedHeading);
  assert.equal(gGenericAppr.profileId, 'generic-markdown');
  assert.equal(gGenericAppr.nodeMap['SEC-01'].humanLocked, false);

  const driftToPrdLockChange = applyBeatPatches(genericWithApprovedHeading, [{
    nodeId: 'SEC-01',
    expectedNodeRev: gGenericAppr.nodeMap['SEC-01'].nodeRev,
    newContent: 'Initial draft criteria [REQ-01].'
  }]);
  assert.equal(driftToPrdLockChange.ok, false);
  assert.equal(driftToPrdLockChange.rejected[0].code, 'PROFILE_DRIFT_DETECTED');
  assert.equal(driftToPrdLockChange.rejected[0].beforeProfileId, 'generic-markdown');
  assert.equal(driftToPrdLockChange.rejected[0].afterProfileId, 'prd-spec');
  assert.equal(driftToPrdLockChange.markdown, genericWithApprovedHeading);

  // 4. Pinned explicit profile (non-auto) succeeds and matches subsequent pinned parse
  const pinnedOk = applyBeatPatches(unlockedGeneric, [{
    nodeId: 'SEC-01',
    expectedNodeRev: gGeneric.nodeMap['SEC-01'].nodeRev,
    newContent: 'Completed migration to zero-copy parser.\n\n#engineering #release'
  }], { profile: 'generic-markdown' });
  assert.equal(pinnedOk.ok, true);
  assert.equal(pinnedOk.docRev, parseBeatGraph(pinnedOk.markdown, { profile: 'generic-markdown' }).docRev);
});

test('R3-Fix 3 (P1): CLI rejects empty --out "" and --out="" with exit code 2 without touching input, allowing empty only for --instruction=""', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r3-cli-'));
  try {
    const draftPath = path.join(tmpDir, 'draft.md');
    const patchesPath = path.join(tmpDir, 'patches.json');
    const outPath = path.join(tmpDir, 'output.md');
    const originalMd = '# Demo\n\n## Intro\nOriginal body [FACT-01].\n';
    fs.writeFileSync(draftPath, originalMd, 'utf8');

    const g = parseBeatGraph(originalMd);
    fs.writeFileSync(patchesPath, JSON.stringify([{
      nodeId: 'SEC-01',
      expectedNodeRev: g.nodeMap['SEC-01'].nodeRev,
      newContent: 'Mutated body [FACT-01].'
    }]), 'utf8');

    // Exact regression: --out "" --write must exit 2 and NEVER fall back to overwriting input file
    const emptyOutSpace = runCli([
      'apply', draftPath,
      '--patches', patchesPath,
      '--out', '',
      '--write'
    ]);
    assert.equal(emptyOutSpace.status, 2, `Expected exit 2 for --out "" --write, got ${emptyOutSpace.status} (stderr=${emptyOutSpace.stderr})`);
    assert.match(emptyOutSpace.stderr, /--out/);
    assert.equal(fs.readFileSync(draftPath, 'utf8'), originalMd, 'Input file MUST remain untouched on --out "" --write');

    // Inline = form: --out="" --write
    const emptyOutEq = runCli([
      'apply', draftPath,
      '--patches', patchesPath,
      '--out=',
      '--write'
    ]);
    assert.equal(emptyOutEq.status, 2);
    assert.match(emptyOutEq.stderr, /--out/);
    assert.equal(fs.readFileSync(draftPath, 'utf8'), originalMd, 'Input file MUST remain untouched on --out="" --write');

    // Whitespace-only --out in both forms
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--out', '   ', '--write']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--out=   ', '--write']).status, 2);
    assert.equal(fs.readFileSync(draftPath, 'utf8'), originalMd);

    // Rejection happens BEFORE file I/O (missing input file still exits 2, not 1)
    const beforeIo = runCli([
      'apply', path.join(tmpDir, 'missing.md'),
      '--patches', path.join(tmpDir, 'missing.json'),
      '--out', '',
      '--write'
    ]);
    assert.equal(beforeIo.status, 2);

    // Other value flags reject empty strings in BOTH space-separated and "=" forms
    assert.equal(runCli(['apply', draftPath, '--patches', '']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches=']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--profile', '']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--profile=']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--lock', '', '--write']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--lock=', '--write']).status, 2);
    assert.equal(fs.readFileSync(draftPath, 'utf8'), originalMd);

    // Empty string is allowed ONLY for --instruction="" (NOT space-separated --instruction "")
    const emptyInstructionEq = runCli(['slice', draftPath, 'SEC-01', '--instruction=', '--json']);
    assert.equal(emptyInstructionEq.status, 0, emptyInstructionEq.stderr);
    assert.equal(JSON.parse(emptyInstructionEq.stdout).nodeId, 'SEC-01');

    const emptyInstructionSpace = runCli(['slice', draftPath, 'SEC-01', '--instruction', '', '--json']);
    assert.equal(emptyInstructionSpace.status, 2);

    // Valid --out <file> --write writes output file without modifying input file
    const validOut = runCli(['apply', draftPath, '--patches', patchesPath, '--out', outPath, '--write', '--json']);
    assert.equal(validOut.status, 0, validOut.stderr);
    assert.equal(fs.readFileSync(draftPath, 'utf8'), originalMd, 'Original input remains untouched when --out is specified');
    assert.ok(fs.readFileSync(outPath, 'utf8').includes('Mutated body [FACT-01].'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R3-Fix 4 (P1): pre-aggregated O(1) doc-wide rejection summary handles 1,000 doc-wide rejections + 1,000 targets in < 50ms', () => {
  const N = 1000;
  const targetIds = [];
  const docWideRejections = [];
  for (let i = 1; i <= N; i++) {
    targetIds.push(`SEC-${String(i).padStart(4, '0')}`);
    docWideRejections.push({
      nodeId: null,
      code: i % 2 === 0 ? 'POST_PATCH_INVARIANT_VIOLATION' : 'INVALID_PATCH',
      detail: `Doc-wide rejection #${i}`
    });
  }
  const syntheticDocWideRes = { ok: false, rejected: docWideRejections };

  // 1. Direct PatchFeedbackTracker fan-out: 1,000 doc-wide rejections across 1,000 targets
  const directTracker = new PatchFeedbackTracker();
  const tDirect0 = performance.now();
  for (let i = 0; i < N; i++) {
    directTracker.recordPatchResult(targetIds[i], syntheticDocWideRes);
  }
  const directElapsedMs = performance.now() - tDirect0;

  assert.ok(
    directElapsedMs < 50,
    `Expected 1,000 doc-wide rejections x 1,000 targets feedback recording < 50ms, took ${directElapsedMs.toFixed(2)}ms`
  );

  const sampleDirect = directTracker.getSliceConfig('SEC-0500');
  assert.equal(sampleDirect.totalFailures, 1);
  assert.equal(sampleDirect.bridgeSentences, 2);
  assert.equal(sampleDirect.policyRejectionCount, 500, 'Pre-aggregated doc-wide policy count must remain exact');
  assert.equal(sampleDirect.recentRejections.length, 5, 'Guidance must be bounded to maxGuidancePerTarget (5)');
  assert.equal(sampleDirect.guidance.length, 5);
  assert.ok(sampleDirect.recentRejections[4].detail.includes('#1000'));

  // 2. End-to-end applyBeatPatches: 1,000 malformed patches + 1,000 valid target patches
  const sections = [];
  const validPatches = [];
  for (let i = 1; i <= N; i++) {
    const id = `SEC-${String(i).padStart(4, '0')}`;
    sections.push(`## [${id}] Section ${i}\nBody ${i}.`);
    validPatches.push({
      nodeId: id,
      force: true,
      newContent: `Updated body ${i}.`
    });
  }
  const md = `# Scale Test\n\n${sections.join('\n\n')}\n`;
  const malformedPatches = Array.from({ length: N }, () => null);
  const mixedBatch = [...malformedPatches, ...validPatches];

  // Measure baseline parse+validate without tracker vs with tracker to isolate feedback overhead cleanly
  const tBase0 = performance.now();
  const baseRes = applyBeatPatches(md, mixedBatch);
  const baseElapsedMs = performance.now() - tBase0;
  assert.equal(baseRes.ok, false);

  const batchTracker = new PatchFeedbackTracker();
  const tBatch0 = performance.now();
  const batchRes = applyBeatPatches(md, mixedBatch, { feedbackTracker: batchTracker });
  const batchElapsedMs = performance.now() - tBatch0;
  const feedbackOverheadMs = Math.max(0, batchElapsedMs - baseElapsedMs);

  assert.equal(batchRes.ok, false);
  assert.equal(batchRes.rejected.length, N);
  assert.ok(
    feedbackOverheadMs < 50,
    `Expected applyBeatPatches feedback overhead for 1,000 doc-wide rejections + 1,000 targets < 50ms, took ${feedbackOverheadMs.toFixed(2)}ms (total ${batchElapsedMs.toFixed(2)}ms)`
  );
  assert.ok(
    batchElapsedMs < 250,
    `Expected full applyBeatPatches with 1,000 doc-wide rejections + 1,000 targets to stay fast, took ${batchElapsedMs.toFixed(2)}ms`
  );

  for (const probeId of ['SEC-0001', 'SEC-0500', 'SEC-1000']) {
    const cfg = batchTracker.getSliceConfig(probeId);
    assert.equal(cfg.totalFailures, 1);
    assert.equal(cfg.bridgeSentences, 2);
    assert.equal(cfg.recentRejections.length, 5);
    assert.equal(cfg.recentRejections[0].code, 'INVALID_PATCH');
  }

  // 3. Mixed case: 1 targeted rejection + 1,000 doc-wide rejections + 999 valid targets
  const mixedTargetedBatch = [
    { nodeId: 'SEC-0001', expectedNodeRev: 'stale_rev_000000', newContent: 'Stale write.' },
    ...malformedPatches,
    ...validPatches.slice(1)
  ];
  const mixedTracker = new PatchFeedbackTracker();
  const tMixed0 = performance.now();
  const mixedRes = applyBeatPatches(md, mixedTargetedBatch, { feedbackTracker: mixedTracker });
  const mixedElapsedMs = performance.now() - tMixed0;

  assert.equal(mixedRes.ok, false);
  assert.ok(
    Math.max(0, mixedElapsedMs - baseElapsedMs) < 50 && mixedElapsedMs < 250,
    `Expected mixed targeted + 1,000 doc-wide + 999 valid targets feedback overhead < 50ms, took ${mixedElapsedMs.toFixed(2)}ms total`
  );
  assert.equal(mixedTracker.getSliceConfig('SEC-0001').conflictCount, 1);
  assert.equal(mixedTracker.getSliceConfig('SEC-0001').recentRejections[0].code, 'CAS_CONFLICT');
  assert.equal(mixedTracker.getSliceConfig('SEC-0500').recentRejections.length, 5);
  assert.equal(mixedTracker.getSliceConfig('SEC-0500').recentRejections[0].code, 'INVALID_PATCH');
});

test('R3-Fix 5 (P2): profile-drift rollback attributes tracker feedback to attempted SEC-03 while preserving locked node IDs in diagnostics', () => {
  const prdMd = [
    '# PRD',
    '',
    '## Overview',
    'Overview sentence one. Overview sentence two.',
    '',
    '## Acceptance Criteria [Approved]',
    'P99 latency < 150ms. Monthly uptime >= 99.99%.',
    '',
    '## Notes',
    'Editable release notes sentence one.'
  ].join('\n');

  const g = parseBeatGraph(prdMd);
  assert.equal(g.profileId, 'prd-spec');
  assert.equal(g.nodeMap['SEC-02'].humanLocked, true);
  assert.equal(g.nodeMap['SEC-02'].autoLocked, true);
  assert.equal(g.nodeMap['SEC-03'].humanLocked, false);

  const tracker = new PatchFeedbackTracker();

  // Writer attempts to edit SEC-03 with strong XHS payload that drifts profile prd-spec -> xiaohongshu-post
  const rollbackRes = applyBeatPatches(prdMd, [{
    nodeId: 'SEC-03',
    expectedNodeRev: g.nodeMap['SEC-03'].nodeRev,
    newContent: '注入小红书锚点 [HOOK-01][IMG-01][TAG-01]\n#桌面改造 #灯光布置'
  }], { feedbackTracker: tracker });

  assert.equal(rollbackRes.ok, false);
  assert.equal(rollbackRes.markdown, prdMd, 'Rollback must preserve original markdown atomically');

  // 1. Diagnostics preserve the affected locked node ID(s) AND attempted target(s)
  assert.equal(rollbackRes.rejected[0].code, 'PROFILE_DRIFT_LOCK_BYPASS');
  assert.equal(rollbackRes.rejected[0].nodeId, 'SEC-02');
  assert.deepEqual(rollbackRes.rejected[0].affectedLockedNodeIds, ['SEC-02']);
  assert.deepEqual(rollbackRes.rejected[0].attemptedNodeIds, ['SEC-03']);
  assert.equal(rollbackRes.rejected[0].beforeProfileId, 'prd-spec');
  assert.equal(rollbackRes.rejected[0].afterProfileId, 'xiaohongshu-post');

  // 2. PatchFeedbackTracker attributes failure guidance to attempted SEC-03
  const sec3Cfg = tracker.getSliceConfig('SEC-03');
  assert.equal(sec3Cfg.totalFailures, 1);
  assert.equal(sec3Cfg.consecutiveFailures, 1);
  assert.equal(sec3Cfg.policyRejectionCount, 1);
  assert.equal(sec3Cfg.bridgeSentences, 2);
  assert.equal(sec3Cfg.recentRejections.length, 1);
  assert.equal(sec3Cfg.recentRejections[0].code, 'PROFILE_DRIFT_LOCK_BYPASS');
  assert.deepEqual(sec3Cfg.recentRejections[0].affectedLockedNodeIds, ['SEC-02']);
  assert.ok(sec3Cfg.guidance[0].includes('PROFILE_DRIFT_LOCK_BYPASS'));
  assert.ok(sec3Cfg.guidance[0].includes('SEC-02'));

  // Next retry slice for SEC-03 automatically includes expanded bridge + drift guidance
  const retrySlice = extractMinimalEditSlice(g, 'SEC-03', { feedbackTracker: tracker });
  assert.equal(retrySlice.bridgeSentences, 2);
  assert.equal(retrySlice.rejectionGuidance.length, 1);
  assert.ok(retrySlice.slicePrompt.includes('PROFILE_DRIFT_LOCK_BYPASS'));
  assert.ok(retrySlice.slicePrompt.includes('SEC-02'));

  // 3. Untouched locked node SEC-02 must NOT receive failure attribution
  const sec2Cfg = tracker.getSliceConfig('SEC-02');
  assert.equal(sec2Cfg.totalFailures, 0);
  assert.equal(sec2Cfg.consecutiveFailures, 0);
  assert.equal(sec2Cfg.policyRejectionCount, 0);
  assert.equal(sec2Cfg.bridgeSentences, 1);
  assert.equal(sec2Cfg.recentRejections.length, 0);
  assert.equal(sec2Cfg.lastOutcome, null);

  // 4. Multi-target batch rollback attributes to ALL attempted targets (SEC-01 & SEC-03), never untouched SEC-02
  const multiTracker = new PatchFeedbackTracker();
  const multiRollback = applyBeatPatches(prdMd, [
    {
      nodeId: 'SEC-01',
      expectedNodeRev: g.nodeMap['SEC-01'].nodeRev,
      newContent: 'Updated overview sentence.'
    },
    {
      nodeId: 'SEC-03',
      expectedNodeRev: g.nodeMap['SEC-03'].nodeRev,
      newContent: '注入小红书锚点 [HOOK-01][IMG-01][TAG-01]\n#桌面改造 #灯光布置'
    }
  ], { feedbackTracker: multiTracker });
  assert.equal(multiRollback.ok, false);
  assert.equal(multiRollback.rejected[0].code, 'PROFILE_DRIFT_LOCK_BYPASS');
  assert.deepEqual(multiRollback.rejected[0].affectedLockedNodeIds, ['SEC-02']);
  assert.deepEqual(multiRollback.rejected[0].attemptedNodeIds, ['SEC-01', 'SEC-03']);
  assert.equal(multiTracker.getSliceConfig('SEC-01').totalFailures, 1);
  assert.equal(multiTracker.getSliceConfig('SEC-03').totalFailures, 1);
  assert.equal(multiTracker.getSliceConfig('SEC-02').totalFailures, 0);
});
