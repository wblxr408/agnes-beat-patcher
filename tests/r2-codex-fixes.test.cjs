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
  applyBeatPatches,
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

test('R2-Fix 1 (P1): CLI rejects option-like tokens for value flags with exit code 2 BEFORE file I/O while preserving "-" for stdin', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-r2-cli-'));
  try {
    const draftPath = path.join(tmpDir, 'draft.md');
    const patchesPath = path.join(tmpDir, 'patches.json');
    const originalMd = '# Demo\n\n## Intro\nOriginal body [FACT-01].\n';
    fs.writeFileSync(draftPath, originalMd, 'utf8');

    const g = parseBeatGraph(originalMd);
    const patchPayload = JSON.stringify([{
      nodeId: 'SEC-01',
      expectedNodeRev: g.nodeMap['SEC-01'].nodeRev,
      newContent: 'Mutated body [FACT-01].'
    }]);
    fs.writeFileSync(patchesPath, patchPayload, 'utf8');

    // Exact regression: --lock --dry-run --write must NOT treat --dry-run as lock ID and must NOT write file
    const missingLockVal = runCli([
      'apply', draftPath,
      '--patches', patchesPath,
      '--lock', '--dry-run', '--write'
    ]);
    assert.equal(missingLockVal.status, 2, `Expected exit 2, got ${missingLockVal.status} (stderr=${missingLockVal.stderr})`);
    assert.match(missingLockVal.stderr, /Missing value for "--lock"/);
    assert.equal(fs.readFileSync(draftPath, 'utf8'), originalMd, 'File on disk MUST remain completely untouched');

    // Rejection must happen BEFORE file I/O (missing draft file still exits 2, not 1)
    const beforeIo = runCli([
      'apply', path.join(tmpDir, 'nonexistent.md'),
      '--patches', path.join(tmpDir, 'nonexistent.json'),
      '--lock', '--dry-run', '--write'
    ]);
    assert.equal(beforeIo.status, 2);
    assert.match(beforeIo.stderr, /Missing value for "--lock"/);

    // Other value flags followed by option-like tokens (--flag, -h, --) must also exit 2
    assert.equal(runCli(['apply', draftPath, '--patches', '--write']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--out', '--dry-run']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--profile', '-h']).status, 2);
    assert.equal(runCli(['apply', draftPath, '--patches', patchesPath, '--lock', '--', '--write']).status, 2);
    assert.equal(runCli(['graph', draftPath, '--lock', '-v']).status, 2);
    assert.equal(fs.readFileSync(draftPath, 'utf8'), originalMd, 'No rejected invocation may modify file');

    // Standalone "-" for stdin MUST still work for both --patches - and <draft.md> = -
    const stdinPatchesOk = runCli(['apply', draftPath, '--patches', '-', '--dry-run', '--json'], {
      input: patchPayload
    });
    assert.equal(stdinPatchesOk.status, 0, stdinPatchesOk.stderr);
    assert.equal(JSON.parse(stdinPatchesOk.stdout).ok, true);

    const stdinDraftOk = runCli(['apply', '-', '--patches', patchesPath, '--dry-run', '--json'], {
      input: originalMd
    });
    assert.equal(stdinDraftOk.status, 0, stdinDraftOk.stderr);
    assert.equal(JSON.parse(stdinDraftOk.stdout).ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R2-Fix 2 (P1): post-patch verification catches auto-detect profile drift lock bypass and rolls back atomically', () => {
  const prdMd = [
    '# PRD',
    '',
    '## Overview',
    'Initial overview paragraph.',
    '',
    '## SLA [approved]',
    'P99 latency < 150ms and 99.99% uptime guaranteed.'
  ].join('\n');

  const g = parseBeatGraph(prdMd);
  assert.equal(g.profileId, 'prd-spec');
  assert.equal(g.nodeMap['TITLE-01'].content, 'PRD');
  assert.equal(g.nodeMap['SEC-02'].humanLocked, true);
  assert.equal(g.nodeMap['SEC-02'].autoLocked, true);

  // Attack: rename `# PRD` to `# Plan` so next auto-detected run drifts to generic-markdown and unlocks SLA
  const driftRes = applyBeatPatches(prdMd, [{
    nodeId: 'TITLE-01',
    expectedNodeRev: g.nodeMap['TITLE-01'].nodeRev,
    newContent: 'Plan'
  }]);
  assert.equal(driftRes.ok, false);
  assert.equal(driftRes.rejected[0].code, 'PROFILE_DRIFT_LOCK_BYPASS');
  assert.equal(driftRes.rejected[0].nodeId, 'SEC-02');
  assert.equal(driftRes.rejected[0].beforeProfileId, 'prd-spec');
  assert.equal(driftRes.rejected[0].afterProfileId, 'generic-markdown');
  assert.equal(driftRes.markdown, prdMd, 'Original markdown must be preserved atomically on rollback');

  // Same check when profile: 'auto' is passed explicitly
  const driftExplicitAuto = applyBeatPatches(prdMd, [{
    nodeId: 'TITLE-01',
    expectedNodeRev: g.nodeMap['TITLE-01'].nodeRev,
    newContent: 'Plan'
  }], { profile: 'auto' });
  assert.equal(driftExplicitAuto.ok, false);
  assert.equal(driftExplicitAuto.rejected[0].code, 'PROFILE_DRIFT_LOCK_BYPASS');
  assert.equal(driftExplicitAuto.markdown, prdMd);

  // Legitimate edit that does NOT drift profile still succeeds cleanly
  const validEdit = applyBeatPatches(prdMd, [{
    nodeId: 'SEC-01',
    expectedNodeRev: g.nodeMap['SEC-01'].nodeRev,
    newContent: 'Refined overview paragraph keeping PRD identity.'
  }]);
  assert.equal(validEdit.ok, true);
  assert.equal(validEdit.profileId, 'prd-spec');

  // Explicit pinned profile (not 'auto') is intentionally pinned by caller and stays locked under prd-spec
  const pinnedRes = applyBeatPatches(prdMd, [{
    nodeId: 'TITLE-01',
    expectedNodeRev: g.nodeMap['TITLE-01'].nodeRev,
    newContent: 'Plan'
  }], { profile: 'prd-spec' });
  assert.equal(pinnedRes.ok, true);

  // Explicit lockedNodeIds bypass via profile drift (wechat-draft -> xiaohongshu-post invalidates BEAT-02)
  const wechatMd = [
    '## 正文',
    '### 第一节',
    '原始段落内容 [FACT-01]。',
    '',
    '### 第二节',
    '人工锁定段落 [FACT-02]。'
  ].join('\n');
  const wg = parseBeatGraph(wechatMd, { lockedNodeIds: ['BEAT-02'] });
  assert.equal(wg.profileId, 'wechat-draft');
  const driftWechat = applyBeatPatches(wechatMd, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: wg.nodeMap['BEAT-01'].nodeRev,
    newContent: '注入小红书锚点 [HOOK-01][IMG-01][TAG-01]\n#好物推荐 #桌面改造'
  }], { lockedNodeIds: ['BEAT-02'] });
  assert.equal(driftWechat.ok, false);
  assert.equal(driftWechat.rejected[0].code, 'PROFILE_DRIFT_LOCK_BYPASS');
  assert.equal(driftWechat.rejected[0].nodeId, 'BEAT-02');
  assert.equal(driftWechat.markdown, wechatMd);
});

test('R2-Fix 3 (P1): approval locks propagate to nested H3/H4 subsections and lock a sole approved H1 with its body', () => {
  // Part A: Nested H3/H4 under approved H2 stay locked; subsequent sibling H2/H3 stay unlocked
  const nestedPrd = [
    '# Payment Gateway PRD',
    '',
    '## Acceptance Criteria & SLA [approved]',
    'Top-level SLA summary [KPI-01].',
    '',
    '### Latency SLO',
    'P99 latency under 150ms.',
    '',
    '#### Burst Handling',
    'Sustain 10k RPS for 10 minutes.',
    '',
    '### Availability SLO',
    '99.99% monthly uptime.',
    '',
    '## Appendix',
    'Non-binding implementation notes [REQ-01].',
    '',
    '### Open Notes',
    'Editable appendix subsection.'
  ].join('\n');

  const gNested = parseBeatGraph(nestedPrd);
  assert.equal(gNested.profileId, 'prd-spec');
  assert.equal(gNested.nodeMap['SEC-01'].humanLocked, true);
  assert.equal(gNested.nodeMap['SEC-01'].autoLocked, true);
  assert.equal(gNested.nodeMap['SEC-02'].parentSectionId, 'SEC-01');
  assert.equal(gNested.nodeMap['SEC-02'].humanLocked, true, 'H3 child under approved H2 must be locked');
  assert.equal(gNested.nodeMap['SEC-02'].autoLocked, true);
  assert.equal(gNested.nodeMap['SEC-03'].parentSectionId, 'SEC-02');
  assert.equal(gNested.nodeMap['SEC-03'].humanLocked, true, 'H4 grandchild under approved H2 must be locked');
  assert.equal(gNested.nodeMap['SEC-03'].autoLocked, true);
  assert.equal(gNested.nodeMap['SEC-04'].parentSectionId, 'SEC-01');
  assert.equal(gNested.nodeMap['SEC-04'].humanLocked, true, 'Second H3 child under approved H2 must be locked');
  assert.equal(gNested.nodeMap['SEC-05'].humanLocked, false, 'Sibling H2 after approved tree must remain unlocked');
  assert.equal(gNested.nodeMap['SEC-06'].humanLocked, false, 'H3 under unlocked sibling H2 must remain unlocked');

  for (const lockedId of ['SEC-01', 'SEC-02', 'SEC-03', 'SEC-04']) {
    const attempt = applyBeatPatches(nestedPrd, [{
      nodeId: lockedId,
      expectedNodeRev: gNested.nodeMap[lockedId].nodeRev,
      newContent: 'Unauthorized relaxation of SLA.'
    }]);
    assert.equal(attempt.ok, false, `Expected ${lockedId} to be rejected`);
    assert.equal(attempt.rejected[0].code, 'HUMAN_LOCKED');
  }

  // Unlocked sibling H3 remains editable
  const unlockedEdit = applyBeatPatches(nestedPrd, [{
    nodeId: 'SEC-06',
    expectedNodeRev: gNested.nodeMap['SEC-06'].nodeRev,
    newContent: 'Updated appendix subsection notes.'
  }]);
  assert.equal(unlockedEdit.ok, true);

  // Part B: Sole approved H1 must NOT become an unlocked TITLE-01 with editable body
  const soleApprovedH1 = [
    '# Service SLA & Acceptance Criteria [approved]',
    '',
    'P99 latency must remain below 150ms [KPI-01].',
    'Availability >= 99.99%.'
  ].join('\n');

  const gSole = parseBeatGraph(soleApprovedH1);
  assert.equal(gSole.profileId, 'prd-spec');
  assert.equal(gSole.nodeMap['TITLE-01'], undefined, 'Sole approved H1 must not be downgraded into unlocked title');
  assert.equal(gSole.nodes.length, 1);
  assert.equal(gSole.nodes[0].kind, 'section');
  assert.equal(gSole.nodes[0].headingLevel, 1);
  assert.equal(gSole.nodes[0].humanLocked, true);
  assert.equal(gSole.nodes[0].autoLocked, true);
  assert.ok(gSole.nodes[0].content.includes('P99 latency must remain below 150ms'));
  assert.equal(renderBeatGraph(gSole), soleApprovedH1, 'Sole approved H1 round-trip must be byte-identical');

  const soleAttempt = applyBeatPatches(soleApprovedH1, [{
    nodeId: gSole.nodes[0].nodeId,
    expectedNodeRev: gSole.nodes[0].nodeRev,
    newContent: 'Relaxed SLA body [KPI-01].'
  }]);
  assert.equal(soleAttempt.ok, false);
  assert.equal(soleAttempt.rejected[0].code, 'HUMAN_LOCKED');

  // Part C: Sole approved H1 with nested H2 and H3 subsections locks the entire tree
  const soleH1WithChildren = [
    '# Acceptance Criteria & SLA [approved]',
    '',
    'Core contractual terms [KPI-01].',
    '',
    '## Latency Targets',
    'P99 < 150ms.',
    '',
    '### Regional Breakdown',
    'US-East < 120ms.'
  ].join('\n');

  const gSoleTree = parseBeatGraph(soleH1WithChildren);
  assert.equal(gSoleTree.profileId, 'prd-spec');
  assert.equal(gSoleTree.nodeMap['TITLE-01'], undefined);
  assert.equal(gSoleTree.nodes.length, 3);
  for (const n of gSoleTree.nodes) {
    assert.equal(n.humanLocked, true, `Node ${n.nodeId} under sole approved H1 must be locked`);
    assert.equal(n.autoLocked, true);
  }
  assert.equal(renderBeatGraph(gSoleTree), soleH1WithChildren);
});

test('R2-Fix 4 (P1): shared headings (候选标题/封面文案) do not override Xiaohongshu detection or disable ad-law guardrails', () => {
  const xhsWithSharedHeading = [
    '## 候选标题',
    '1. 3步搞定桌面灯光布置 [HOOK-01]',
    '',
    '## 正文',
    '买完屏幕挂灯还是刺眼？试试这个 15 度夹角方案 [HOOK-01]。',
    '',
    '#标签'
  ].join('\n');

  const detected1 = detectDocumentProfile(xhsWithSharedHeading);
  assert.equal(detected1.id, 'xiaohongshu-post');

  const g1 = parseBeatGraph(xhsWithSharedHeading);
  assert.equal(g1.profileId, 'xiaohongshu-post');
  assert.equal(renderBeatGraph(g1), xhsWithSharedHeading);

  // Xiaohongshu ad-law banned phrase must be enforced!
  const sec1 = g1.nodes.find((n) => n.kind === 'section');
  assert.ok(sec1);
  const adLawReject = applyBeatPatches(xhsWithSharedHeading, [{
    nodeId: sec1.nodeId,
    expectedNodeRev: sec1.nodeRev,
    newContent: '这款挂灯做到全网最低，闭眼冲 [HOOK-01]。'
  }]);
  assert.equal(adLawReject.ok, false);
  assert.equal(adLawReject.rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');

  // XHS post with BOTH 候选标题 + 封面文案 + HOOK/IMG/TAG + hashtags
  const xhsFullShared = [
    '## 候选标题',
    '1. 桌面改造避坑指南 [HOOK-01]',
    '',
    '## 封面文案',
    '前后对比实拍 [IMG-01]',
    '',
    '## 正文',
    '实测调灯 3 步立刻不刺眼 [HOOK-01]。',
    '',
    '#桌面改造 #灯光布置 [TAG-01]'
  ].join('\n');

  assert.equal(detectDocumentProfile(xhsFullShared).id, 'xiaohongshu-post');
  const gFull = parseBeatGraph(xhsFullShared);
  assert.equal(gFull.profileId, 'xiaohongshu-post');
  assert.equal(renderBeatGraph(gFull), xhsFullShared);

  // Genuine WeChat draft with ## 正文 + ### beats (no XHS signals) still selects wechat-draft
  const pureWechat = [
    '## 候选标题',
    '1. 3D 台灯背面实测',
    '',
    '## 封面文案',
    '单图生成背面草模 [ASSET-01]',
    '',
    '## 正文',
    '### 第一节 痛点',
    '讨论一下和传统流程的差异 [FACT-01]。',
    '',
    '### 第二节 实测',
    '演示过程详见 [DEMO-01]。'
  ].join('\n');
  assert.equal(detectDocumentProfile(pureWechat).id, 'wechat-draft');

  // Minimal WeChat draft (## 正文 + ### beats only) still selects wechat-draft
  const minimalWechat = '## 正文\n### 第一节\n实测正文 [FACT-01]。\n';
  assert.equal(detectDocumentProfile(minimalWechat).id, 'wechat-draft');

  // PRD containing ## 候选标题 alongside PRD signals is NOT forced to wechat-draft
  const prdWithSharedHeading = [
    '# Launch PRD',
    '',
    '## 候选标题',
    '1. Release Candidate A',
    '',
    '## Functional Requirements',
    'Must satisfy [REQ-01] and [API-01].',
    '',
    '## Acceptance Criteria [approved]',
    'Target [KPI-01].'
  ].join('\n');
  assert.equal(detectDocumentProfile(prdWithSharedHeading).id, 'prd-spec');
});

test('R2-Fix 5 (P1): leading UTF-8 BOM is excluded from first-line editable spans and preserved byte-identically across headingless WeChat/XHS/generic patches', () => {
  // 1. Headingless WeChat body with BOM
  const bomWechat = '\uFEFF第一段无标题微信正文 [FACT-01]。\n第二行补充说明。';
  const gw = parseBeatGraph(bomWechat, { profile: 'wechat-draft' });
  assert.equal(gw.nodeMap['BEAT-01'].contentStart, 1);
  assert.equal(gw.nodeMap['BEAT-01'].nodeStart, 1);
  assert.equal(gw.nodeMap['BEAT-01'].content.startsWith('\uFEFF'), false);
  assert.equal(renderBeatGraph(gw), bomWechat);

  const patchedWechat = applyBeatPatches(bomWechat, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: gw.nodeMap['BEAT-01'].nodeRev,
    newContent: '更新后的无标题微信正文 [FACT-01]。'
  }], { profile: 'wechat-draft' });
  assert.equal(patchedWechat.ok, true);
  assert.equal(patchedWechat.markdown, '\uFEFF更新后的无标题微信正文 [FACT-01]。');

  // 2. Headingless WeChat fenced intro with BOM
  const bomWechatFence = '\uFEFF```js\nconst a = 1;\n```\n正文收尾 [FACT-01]。';
  const gwf = parseBeatGraph(bomWechatFence, { profile: 'wechat-draft' });
  assert.equal(gwf.nodeMap['BEAT-01'].contentStart, 1);
  assert.equal(gwf.nodeMap['BEAT-01'].content.startsWith('```js'), true);
  const patchedWechatFence = applyBeatPatches(bomWechatFence, [{
    nodeId: 'BEAT-01',
    expectedNodeRev: gwf.nodeMap['BEAT-01'].nodeRev,
    newContent: '```js\nconst a = 2;\n```\n新收尾 [FACT-01]。'
  }], { profile: 'wechat-draft' });
  assert.equal(patchedWechatFence.ok, true);
  assert.equal(patchedWechatFence.markdown, '\uFEFF```js\nconst a = 2;\n```\n新收尾 [FACT-01]。');

  // 3. Headingless Xiaohongshu body with BOM (auto-detected)
  const bomXhs = '\uFEFF这款桌面挂灯实测完全不反光 [HOOK-01]。\n\n#桌面改造 #灯光布置 [TAG-01]';
  const gx = parseBeatGraph(bomXhs);
  assert.equal(gx.profileId, 'xiaohongshu-post');
  assert.equal(gx.nodeMap['SEC-01'].contentStart, 1);
  assert.equal(gx.nodeMap['SEC-01'].nodeStart, 1);
  assert.equal(gx.nodeMap['SEC-01'].content.startsWith('\uFEFF'), false);
  assert.equal(renderBeatGraph(gx), bomXhs);

  const patchedXhs = applyBeatPatches(bomXhs, [{
    nodeId: 'SEC-01',
    expectedNodeRev: gx.nodeMap['SEC-01'].nodeRev,
    newContent: '偏前 15 度摆放后屏幕零反光 [HOOK-01]。'
  }]);
  assert.equal(patchedXhs.ok, true);
  assert.equal(patchedXhs.markdown, '\uFEFF偏前 15 度摆放后屏幕零反光 [HOOK-01]。\n\n#桌面改造 #灯光布置 [TAG-01]');

  // 4. Headingless Xiaohongshu fenced intro with BOM
  const bomXhsFence = '\uFEFF```text\n步骤清单\n```\n亲测有效 [HOOK-01]。\n#桌面改造';
  const gxf = parseBeatGraph(bomXhsFence);
  assert.equal(gxf.profileId, 'xiaohongshu-post');
  assert.equal(gxf.nodeMap['SEC-01'].contentStart, 1);
  const patchedXhsFence = applyBeatPatches(bomXhsFence, [{
    nodeId: 'SEC-01',
    expectedNodeRev: gxf.nodeMap['SEC-01'].nodeRev,
    newContent: '```text\n更新清单\n```\n亲测有效 [HOOK-01]。'
  }]);
  assert.equal(patchedXhsFence.ok, true);
  assert.ok(patchedXhsFence.markdown.startsWith('\uFEFF```text\n更新清单\n```'));

  // 5. Generic headingless body with BOM + frontmatter injection guard right after BOM
  const bomGeneric = '\uFEFFPlain headingless document [FACT-01].';
  const gg = parseBeatGraph(bomGeneric);
  assert.equal(gg.nodeMap['SEC-01'].contentStart, 1);
  const patchedGeneric = applyBeatPatches(bomGeneric, [{
    nodeId: 'SEC-01',
    expectedNodeRev: gg.nodeMap['SEC-01'].nodeRev,
    newContent: 'Updated plain document [FACT-01].'
  }]);
  assert.equal(patchedGeneric.ok, true);
  assert.equal(patchedGeneric.markdown, '\uFEFFUpdated plain document [FACT-01].');

  const fmInjectAfterBom = applyBeatPatches(bomGeneric, [{
    nodeId: 'SEC-01',
    expectedNodeRev: gg.nodeMap['SEC-01'].nodeRev,
    newContent: '---\ntitle: injected\n---\nBody'
  }]);
  assert.equal(fmInjectAfterBom.ok, false);
  assert.equal(fmInjectAfterBom.rejected[0].code, 'STRUCTURAL_BOUNDARY_VIOLATION');
});

test('R2-Fix 6 (P2): formatUnifiedDiff emits "\\ No newline at end of file" accurately alongside other line edits', () => {
  // Exact regression case: line 1 changed AND line 2 gained trailing newline
  const diffAddNl = formatUnifiedDiff('a\nb', 'A\nb\n', 'eof.md');
  assert.equal(diffAddNl, [
    '--- a/eof.md',
    '+++ b/eof.md',
    '@@ -1,2 +1,2 @@',
    '-a',
    '-b',
    '\\ No newline at end of file',
    '+A',
    '+b',
    ''
  ].join('\n'));

  // Reverse case: line 1 changed AND line 2 lost trailing newline
  const diffRemoveNl = formatUnifiedDiff('a\nb\n', 'A\nb', 'eof.md');
  assert.equal(diffRemoveNl, [
    '--- a/eof.md',
    '+++ b/eof.md',
    '@@ -1,2 +1,2 @@',
    '-a',
    '-b',
    '+A',
    '+b',
    '\\ No newline at end of file',
    ''
  ].join('\n'));

  // Both sides lack trailing newline on unchanged context line at EOF
  const diffBothNoNl = formatUnifiedDiff('a\nb', 'A\nb', 'eof.md');
  assert.equal(diffBothNoNl, [
    '--- a/eof.md',
    '+++ b/eof.md',
    '@@ -1,2 +1,2 @@',
    '-a',
    '+A',
    ' b',
    '\\ No newline at end of file',
    ''
  ].join('\n'));

  // EOF-newline-only difference still emits accurate hunk and marker
  const diffEofOnly = formatUnifiedDiff('a\nb', 'a\nb\n', 'eof.md');
  assert.equal(diffEofOnly, [
    '--- a/eof.md',
    '+++ b/eof.md',
    '@@ -1,2 +1,2 @@',
    ' a',
    '-b',
    '\\ No newline at end of file',
    '+b',
    ''
  ].join('\n'));

  // Distant line edit + EOF newline addition emits two distinct hunks
  const beforeFar = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n');
  const afterFar = ['A', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n') + '\n';
  const diffFar = formatUnifiedDiff(beforeFar, afterFar, 'far.md');
  const hunkHeaders = diffFar.match(/^@@ -\d+,\d+ \+\d+,\d+ @@$/gm) || [];
  assert.equal(hunkHeaders.length, 2, 'Should emit two separate hunks for distant edit + EOF newline change');
  assert.ok(diffFar.includes('-j\n\\ No newline at end of file\n+j\n'));
});

test('R2-Fix 7 (P2): O(N) grouped feedback recording handles 2,000 rejections and document-wide rejections cleanly without O(N^2) filtering', () => {
  const N = 2000;
  const sections = [];
  const patches = [];
  for (let i = 1; i <= N; i++) {
    const id = `SEC-${String(i).padStart(4, '0')}`;
    sections.push(`## [${id}] Section ${i}\nContent ${i}.`);
    patches.push({
      nodeId: id,
      expectedNodeRev: 'stale_rev_00000000',
      newContent: `Updated content ${i}.`
    });
  }
  const md = `# Large Batch Test\n\n${sections.join('\n\n')}\n`;

  // 1. Through applyBeatPatches with feedbackTracker
  const tracker = new PatchFeedbackTracker();
  const t0 = performance.now();
  const failRes = applyBeatPatches(md, patches, { feedbackTracker: tracker });
  const applyElapsedMs = performance.now() - t0;

  assert.equal(failRes.ok, false);
  assert.equal(failRes.rejected.length, N);
  assert.ok(applyElapsedMs < 2000, `Expected O(N) 2,000-rejection batch feedback to stay fast, took ${applyElapsedMs.toFixed(1)}ms`);

  const firstState = tracker.getSliceConfig('SEC-0001');
  const midState = tracker.getSliceConfig('SEC-1000');
  const lastState = tracker.getSliceConfig('SEC-2000');
  for (const [id, st] of [['SEC-0001', firstState], ['SEC-1000', midState], ['SEC-2000', lastState]]) {
    assert.equal(st.conflictCount, 1);
    assert.equal(st.bridgeSentences, 2);
    assert.equal(st.recentRejections.length, 1);
    assert.ok(st.recentRejections[0].detail.includes(id), `Expected ${id} to receive only its own rejection`);
  }

  // 2. Direct per-node loop calling tracker2.recordPatchResult(id, failRes) across 2,000 nodes also runs in O(N)
  const tracker2 = new PatchFeedbackTracker();
  const t1 = performance.now();
  for (let i = 1; i <= N; i++) {
    const id = `SEC-${String(i).padStart(4, '0')}`;
    tracker2.recordPatchResult(id, failRes);
  }
  const directLoopMs = performance.now() - t1;
  assert.ok(directLoopMs < 500, `Expected O(N) cached direct loop over 2,000 rejections, took ${directLoopMs.toFixed(1)}ms`);
  assert.equal(tracker2.getSliceConfig('SEC-1500').conflictCount, 1);
  assert.equal(tracker2.getSliceConfig('SEC-1500').recentRejections.length, 1);
  assert.ok(tracker2.getSliceConfig('SEC-1500').recentRejections[0].detail.includes('SEC-1500'));

  // 3. Document-wide rejections (nodeId: null / missing) are handled separately and delivered cleanly
  const docWideTracker = new PatchFeedbackTracker();
  const docWideRes = {
    ok: false,
    rejected: [
      { nodeId: null, code: 'POST_PATCH_PARSE_ERROR', detail: 'Document-wide re-parse failure' }
    ]
  };
  docWideTracker.recordPatchResult('SEC-0001', docWideRes);
  const dwCfg = docWideTracker.getSliceConfig('SEC-0001');
  assert.equal(dwCfg.totalFailures, 1);
  assert.equal(dwCfg.bridgeSentences, 2);
  assert.equal(dwCfg.recentRejections[0].code, 'POST_PATCH_PARSE_ERROR');

  // Document-wide rejection via applyBeatPatches (e.g. DUPLICATE_EXPLICIT_ID or INVALID_PATCH mixed with valid patch)
  const mixedTracker = new PatchFeedbackTracker();
  const smallMd = '# Doc\n\n## One\nBody one.\n\n## Two\nBody two.\n';
  const gs = parseBeatGraph(smallMd);
  const mixedFail = applyBeatPatches(smallMd, [
    null,
    { nodeId: 'SEC-01', expectedNodeRev: gs.nodeMap['SEC-01'].nodeRev, newContent: 'Valid edit.' }
  ], { feedbackTracker: mixedTracker });
  assert.equal(mixedFail.ok, false);
  assert.equal(mixedFail.rejected[0].code, 'INVALID_PATCH');
  assert.equal(mixedTracker.getSliceConfig('SEC-01').recentRejections[0].code, 'INVALID_PATCH');
});
