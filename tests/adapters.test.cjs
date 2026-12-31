'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const {
  parseBeatGraph,
  PatchFeedbackTracker,
  applyPatchesToFile,
  restoreFromBackup,
  createBatchPatchRunner
} = require('../src/index.cjs');
const { _internal } = require('../src/adapters.cjs');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'agnes-patch.cjs');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir);
}

test('Adapters 1: applyPatchesToFile dryRun leaves file untouched, emits unified diff, and creates zero backups', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-adapter-dry-'));
  try {
    const filePath = path.join(tmpDir, 'draft.md');
    const backupDir = path.join(tmpDir, 'backups');
    const original = [
      '## 候选标题',
      '1. 一张正面图转出 3D 台灯背面',
      '',
      '## 正文',
      '### 第一节 痛点开场',
      '只有一张正面草图时，评审会容易扯皮 [FACT-01]。',
      '',
      '### 第二节 实测数据',
      '首轮回放通过率 8/10 [FACT-02]。'
    ].join('\n') + '\n';

    fs.writeFileSync(filePath, original, 'utf8');
    const beforeBytes = fs.readFileSync(filePath);
    const g = parseBeatGraph(original);

    const res = applyPatchesToFile({
      filePath,
      patches: [{
        nodeId: 'BEAT-02',
        expectedNodeRev: g.nodeMap['BEAT-02'].nodeRev,
        newContent: '内部 10 题回放首轮通过率 8/10（80%），单次耗时 82 秒 [FACT-02]。'
      }],
      dryRun: true,
      backupDir
    });

    assert.equal(res.ok, true);
    assert.equal(res.written, false);
    assert.equal(res.dryRun, true);
    assert.equal(res.backupPath, null);
    assert.equal(res.beforeSha256, sha256(beforeBytes));
    assert.notEqual(res.afterSha256, res.beforeSha256);
    assert.ok(res.diff.includes('--- a/draft.md\n+++ b/draft.md\n'));
    assert.ok(res.diff.includes('-首轮回放通过率 8/10 [FACT-02]。'));
    assert.ok(res.diff.includes('+内部 10 题回放首轮通过率 8/10（80%），单次耗时 82 秒 [FACT-02]。'));

    // Disk state must remain completely untouched with zero backup directory created
    assert.deepEqual(fs.readFileSync(filePath), beforeBytes);
    assert.equal(fs.existsSync(backupDir), false, 'dryRun must not create backupDir');
    assert.deepEqual(listFiles(tmpDir), ['draft.md'], 'no leftover temp files');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adapters 2: applyPatchesToFile live write updates atomically, creates immutable .bak, and restoreFromBackup restores byte-identically with SHA-256 verification', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-adapter-live-'));
  try {
    const filePath = path.join(tmpDir, 'spec.md');
    const backupDir = path.join(tmpDir, 'backups');
    const original = [
      '# Edge Gateway Spec',
      '',
      '## Throughput',
      'Handles 25k RPS per worker [FACT-01].',
      '',
      '## Latency',
      'P99 latency is 12ms [FACT-02].'
    ].join('\n') + '\n';

    fs.writeFileSync(filePath, original, 'utf8');
    const originalBytes = fs.readFileSync(filePath);
    const originalSha = sha256(originalBytes);
    const g = parseBeatGraph(original);

    const res = applyPatchesToFile({
      filePath,
      patches: [{
        nodeId: 'SEC-02',
        expectedNodeRev: g.nodeMap['SEC-02'].nodeRev,
        newContent: 'P99 latency is 6ms after zero-copy refactor [FACT-02].'
      }],
      dryRun: false,
      backupDir
    });

    assert.equal(res.ok, true);
    assert.equal(res.written, true);
    assert.equal(res.dryRun, false);
    assert.equal(typeof res.backupPath, 'string');
    assert.ok(res.backupPath.endsWith('.bak'));
    assert.equal(fs.existsSync(res.backupPath), true);
    assert.equal(res.beforeSha256, originalSha);
    assert.equal(res.afterSha256, sha256(fs.readFileSync(filePath)));
    assert.ok(res.diff.includes('+P99 latency is 6ms after zero-copy refactor [FACT-02].'));

    // Backup snapshot must match original bytes verbatim
    const backupBytes = fs.readFileSync(res.backupPath);
    assert.deepEqual(backupBytes, originalBytes);

    // No orphan .tmp files left in target dir or backup dir
    assert.equal(listFiles(tmpDir).some((f) => f.endsWith('.tmp')), false);
    assert.equal(listFiles(backupDir).some((f) => f.endsWith('.tmp')), false);

    // Live file reflects the surgical update
    const updatedText = fs.readFileSync(filePath, 'utf8');
    assert.ok(updatedText.includes('P99 latency is 6ms after zero-copy refactor [FACT-02].'));
    assert.ok(updatedText.includes('Handles 25k RPS per worker [FACT-01].'));

    // Restore from backup and verify byte-identical recovery + SHA-256 check
    const restored = restoreFromBackup({
      backupPath: res.backupPath,
      targetPath: filePath,
      expectedSha256: originalSha
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.verified, true);
    assert.equal(restored.sha256, originalSha);
    assert.equal(restored.bytes, originalBytes.length);
    assert.deepEqual(fs.readFileSync(filePath), originalBytes);
    assert.equal(fs.existsSync(res.backupPath), true, 'backup snapshot must remain immutable after restore');

    // Missing backup and mismatched checksum must fail cleanly
    assert.throws(
      () => restoreFromBackup({ backupPath: path.join(backupDir, 'missing.bak'), targetPath: filePath }),
      (err) => err.code === 'BACKUP_NOT_FOUND'
    );
    assert.throws(
      () => restoreFromBackup({
        backupPath: res.backupPath,
        targetPath: filePath,
        expectedSha256: '0'.repeat(64)
      }),
      (err) => err.code === 'BACKUP_CHECKSUM_MISMATCH'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adapters 3: CAS conflict and HUMAN_LOCKED rejection leave original untouched with zero backup pollution', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-adapter-fail-'));
  try {
    const filePath = path.join(tmpDir, 'article.md');
    const missingBackupDir = path.join(tmpDir, 'backups-not-created');
    const existingBackupDir = path.join(tmpDir, 'backups-existing');
    fs.mkdirSync(existingBackupDir, { recursive: true });

    const original = [
      '## 候选标题',
      '1. 锁定主标题 [FACT-01]',
      '',
      '## 正文',
      '### 第一节',
      '正文原文内容 [FACT-01]。'
    ].join('\n') + '\n';

    fs.writeFileSync(filePath, original, 'utf8');
    const originalBytes = fs.readFileSync(filePath);
    const g = parseBeatGraph(original, { lockedNodeIds: ['TITLE-01'] });

    // 1. CAS_CONFLICT must NOT touch file or create missingBackupDir
    const casRes = applyPatchesToFile({
      filePath,
      patches: [{
        nodeId: 'BEAT-01',
        expectedNodeRev: 'stale_rev_00000000',
        newContent: '陈旧并发写入 [FACT-01]。'
      }],
      dryRun: false,
      backupDir: missingBackupDir
    });
    assert.equal(casRes.ok, false);
    assert.equal(casRes.written, false);
    assert.equal(casRes.backupPath, null);
    assert.equal(casRes.diff, '');
    assert.equal(casRes.rejected[0].code, 'CAS_CONFLICT');
    assert.deepEqual(fs.readFileSync(filePath), originalBytes);
    assert.equal(fs.existsSync(missingBackupDir), false, 'CAS failure must not create backupDir');

    // 2. HUMAN_LOCKED must NOT touch file or pollute existingBackupDir
    const lockRes = applyPatchesToFile({
      filePath,
      patches: [{
        nodeId: 'TITLE-01',
        expectedNodeRev: g.nodeMap['TITLE-01'].nodeRev,
        newContent: 'Agent 尝试改写锁定标题'
      }],
      options: { lockedNodeIds: ['TITLE-01'] },
      dryRun: false,
      backupDir: existingBackupDir
    });
    assert.equal(lockRes.ok, false);
    assert.equal(lockRes.written, false);
    assert.equal(lockRes.backupPath, null);
    assert.equal(lockRes.diff, '');
    assert.equal(lockRes.rejected[0].code, 'HUMAN_LOCKED');
    assert.deepEqual(fs.readFileSync(filePath), originalBytes);
    assert.deepEqual(listFiles(existingBackupDir), [], 'Lock failure must write zero .bak files');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adapters 4: UTF-8 BOM and CRLF line endings are preserved byte-identically across patch, backup, and restore', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-adapter-bom-crlf-'));
  try {
    const filePath = path.join(tmpDir, 'win-draft.md');
    const backupDir = path.join(tmpDir, 'backups');

    const crlfWithBomText = '\uFEFF' + [
      '## 候选标题',
      '1. Windows CRLF 与 BOM 保真测试',
      '',
      '## 正文',
      '### 第一节',
      '原始第一行 [FACT-01]。',
      '原始第二行。',
      '',
      '### 第二节',
      '未改动段落 [FACT-02]。'
    ].join('\r\n') + '\r\n';

    const originalBuffer = Buffer.from(crlfWithBomText, 'utf8');
    // Verify raw bytes start with UTF-8 BOM (EF BB BF) and contain CRLF (0D 0A)
    assert.deepEqual([...originalBuffer.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.equal(originalBuffer.includes(Buffer.from('\r\n')), true);

    fs.writeFileSync(filePath, originalBuffer);
    const g = parseBeatGraph(crlfWithBomText);

    const patchRes = applyPatchesToFile({
      filePath,
      patches: [{
        nodeId: 'BEAT-01',
        expectedNodeRev: g.nodeMap['BEAT-01'].nodeRev,
        newContent: '更新第一行 [FACT-01]。\n更新第二行。'
      }],
      dryRun: false,
      backupDir
    });

    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.written, true);
    assert.ok(patchRes.backupPath);

    const patchedBuffer = fs.readFileSync(filePath);
    // UTF-8 BOM preserved at bytes 0..2
    assert.deepEqual([...patchedBuffer.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    // Pure CRLF preserved throughout (zero stray bare LF)
    const patchedText = patchedBuffer.toString('utf8');
    assert.ok(patchedText.includes('更新第一行 [FACT-01]。\r\n更新第二行。'));
    assert.equal(patchedText.replace(/\r\n/g, '').includes('\n'), false, 'zero stray LF allowed in CRLF document');
    assert.ok(patchedText.endsWith('未改动段落 [FACT-02]。\r\n'));

    // Backup snapshot matches original raw BOM + CRLF bytes verbatim
    assert.deepEqual(fs.readFileSync(patchRes.backupPath), originalBuffer);

    // Restore brings back exact original BOM + CRLF bytes
    const restoreRes = restoreFromBackup({
      backupPath: patchRes.backupPath,
      targetPath: filePath
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.verified, true);
    assert.deepEqual(fs.readFileSync(filePath), originalBuffer);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adapters 5: atomicWriteBufferSync retries transient EPERM/EBUSY renames and cleans up temp file on fatal error', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-adapter-retry-'));
  try {
    const targetPath = path.join(tmpDir, 'retry.md');
    fs.writeFileSync(targetPath, 'before', 'utf8');

    let calls = 0;
    const flakyRename = (src, dst) => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('transient EPERM');
        err.code = 'EPERM';
        throw err;
      }
      if (calls === 2) {
        const err = new Error('transient EBUSY');
        err.code = 'EBUSY';
        throw err;
      }
      fs.renameSync(src, dst);
    };

    _internal.atomicWriteBufferSync(targetPath, Buffer.from('after-retry', 'utf8'), {
      maxRetries: 4,
      baseDelayMs: 5,
      renameSyncImpl: flakyRename
    });
    assert.equal(calls, 3);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'after-retry');
    assert.deepEqual(listFiles(tmpDir), ['retry.md'], 'temp file must be moved cleanly');

    // Non-transient error must clean up sibling temp file without leaking
    const fatalRename = () => {
      const err = new Error('fatal EXDEV');
      err.code = 'EXDEV';
      throw err;
    };
    assert.throws(
      () => _internal.atomicWriteBufferSync(targetPath, Buffer.from('never-written', 'utf8'), {
        maxRetries: 3,
        baseDelayMs: 5,
        renameSyncImpl: fatalRename
      }),
      (err) => err.code === 'EXDEV'
    );
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'after-retry');
    assert.deepEqual(listFiles(tmpDir), ['retry.md'], 'failed atomic write must remove temp file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adapters 6: createBatchPatchRunner multi-round adaptive feedback loop on wechat-draft (CAS -> policy -> clean shrink + blast planning)', () => {
  const wechatDraft = [
    '## 候选标题',
    '1. 锁定主标题：实测 3D 草模背面 [FACT-01]',
    '',
    '## 封面文案',
    '正面参考图生成背面草模 [ASSET-01]',
    '',
    '## 正文',
    '### 第一节 背景痛点',
    '背景第一句交代需求。背景第二句说明沟通成本。背景第三句引出实测 [FACT-01]。',
    '',
    '### 第二节 核心实测',
    '上传台灯正面参考图并旋转查看背面 [FACT-02][ASSET-01]。',
    '',
    '### 第三节 结论边界',
    '结论第一句汇报通过率。结论第二句说明失败边界。结论第三句总结适用团队 [FACT-03]。'
  ].join('\n');

  const tracker = new PatchFeedbackTracker();
  const runner = createBatchPatchRunner({
    profile: 'wechat-draft',
    feedbackTracker: tracker,
    lockedNodeIds: ['TITLE-01']
  });

  // Plan blast slices for ASSET-01: BEAT-02 + COVER are editable, locked TITLE-01 is separated into lockedImpacted
  const plan = runner.planBlastSlices(wechatDraft, ['ASSET-01']);
  assert.equal(plan.profileId, 'wechat-draft');
  assert.ok(plan.slices.some((s) => s.nodeId === 'BEAT-02'));
  assert.ok(plan.lockedImpacted.some((n) => n.nodeId === 'TITLE-01'));
  assert.equal(plan.slices.some((s) => s.nodeId === 'TITLE-01'), false);

  // Round 1: stale CAS rev on BEAT-02 -> retrySlice returns fresh expectedNodeRev + expanded bridge (1 -> 2)
  const r1 = runner.runRound(wechatDraft, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: 'stale_rev_00000000',
    newContent: '陈旧并发草稿 [FACT-02][ASSET-01]。'
  }], { editInstruction: '补充耗时 82 秒并保持克制表达' });

  assert.equal(r1.ok, false);
  assert.equal(r1.round, 1);
  assert.equal(r1.rejected[0].code, 'CAS_CONFLICT');
  assert.equal(r1.retrySlices.length, 1);
  assert.equal(r1.retrySlices[0].nodeId, 'BEAT-02');
  assert.equal(r1.retrySlices[0].bridgeSentences, 2);
  assert.ok(r1.retrySlices[0].prevBridge.includes('背景第二句'));
  assert.ok(r1.retrySlices[0].prevBridge.includes('背景第三句'));
  assert.ok(r1.retrySlices[0].nextBridge.includes('结论第二句'));
  assert.ok(r1.retrySlices[0].slicePrompt.includes('CAS_CONFLICT'));
  assert.ok(r1.retrySlices[0].slicePrompt.includes('补充耗时 82 秒并保持克制表达'));

  // Round 2: agent uses fresh expectedNodeRev from retrySlice but hits forbidden phrase -> bridge expands 2 -> 3
  const r2 = runner.runRound(wechatDraft, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: r1.retrySlices[0].expectedNodeRev,
    newContent: '耗时 82 秒实现全面领先效果 [FACT-02][ASSET-01]。'
  }]);

  assert.equal(r2.ok, false);
  assert.equal(r2.round, 2);
  assert.equal(r2.rejected[0].code, 'DELTA_FORBIDDEN_PHRASE');
  assert.equal(r2.retrySlices.length, 1);
  assert.equal(r2.retrySlices[0].bridgeSentences, 3);
  assert.ok(r2.retrySlices[0].prevBridge.includes('背景第一句'));
  assert.ok(r2.retrySlices[0].nextBridge.includes('结论第三句'));
  assert.ok(r2.retrySlices[0].slicePrompt.includes('CAS_CONFLICT'));
  assert.ok(r2.retrySlices[0].slicePrompt.includes('DELTA_FORBIDDEN_PHRASE'));

  // Round 3: agent fixes wording using fresh rev -> succeeds, emits diff, shrinks bridge 3 -> 2
  const r3 = runner.runRound(wechatDraft, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: r2.retrySlices[0].expectedNodeRev,
    newContent: '上传台灯正面参考图，耗时 82 秒生成场景代码并旋转查看背面 [FACT-02][ASSET-01]。'
  }]);

  assert.equal(r3.ok, true);
  assert.equal(r3.round, 3);
  assert.deepEqual(r3.retrySlices, []);
  assert.ok(r3.diff.includes('+上传台灯正面参考图，耗时 82 秒生成场景代码并旋转查看背面 [FACT-02][ASSET-01]。'));
  assert.equal(tracker.getSliceConfig('BEAT-02').bridgeSentences, 2);
  assert.equal(tracker.getSliceConfig('BEAT-02').guidance.length, 0);

  // Round 4: second clean pass shrinks bridge back to minimal 1 sentence
  const nextSlice = runner.extractSlice(r3.markdown, 'BEAT-02');
  const r4 = runner.runRound(r3.markdown, [{
    nodeId: 'BEAT-02',
    expectedNodeRev: nextSlice.expectedNodeRev,
    newContent: '上传台灯正面参考图与提示词，约 82 秒生成可旋转背面草模 [FACT-02][ASSET-01]。'
  }]);
  assert.equal(r4.ok, true);
  assert.equal(tracker.getSliceConfig('BEAT-02').bridgeSentences, 1);
  assert.equal(runner.getHistory().length, 4);
});

test('Adapters 7: createBatchPatchRunner multi-round adaptive feedback loop on prd-spec (locked SLA separation, ambiguity retry, drift rollback attribution, and runFileRound)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-adapter-prd-'));
  try {
    const prdPath = path.join(tmpDir, 'checkout-prd.md');
    const backupDir = path.join(tmpDir, 'backups');

    const prdDoc = [
      '# Checkout V2 PRD',
      '',
      '## Functional Requirements',
      'Clients send an Idempotency-Key header for payment retries [REQ-01].',
      '',
      '## Acceptance Criteria & SLA [APPROVED]',
      'P99 latency stays below 150ms with 99.99% availability [KPI-01].',
      '',
      '### Regional Latency SLO',
      'US-East P99 stays below 120ms.',
      '',
      '## Release Notes',
      'Rollout starts with 5% canary traffic in staging [API-01].'
    ].join('\n') + '\n';

    fs.writeFileSync(prdPath, prdDoc, 'utf8');
    const g0 = parseBeatGraph(prdDoc);
    assert.equal(g0.profileId, 'prd-spec');
    assert.equal(g0.nodeMap['SEC-02'].humanLocked, true);
    assert.equal(g0.nodeMap['SEC-03'].humanLocked, true, 'nested H3 under approved SLA must inherit lock');

    const runner = createBatchPatchRunner({
      profile: 'auto',
      strictWarnings: true
    });
    const tracker = runner.getFeedbackTracker();

    // Round 1: SEC-01 hits strict ambiguity ("TBD") AND SEC-02 hits HUMAN_LOCKED
    // -> SEC-01 gets ready-to-feed retrySlice; locked SEC-02 is routed to blockedNodes (not retrySlices)
    const r1 = runner.runFileRound({
      filePath: prdPath,
      backupDir,
      patches: [
        {
          nodeId: 'SEC-01',
          expectedNodeRev: g0.nodeMap['SEC-01'].nodeRev,
          newContent: 'Retry window is TBD for payment requests [REQ-01].'
        },
        {
          nodeId: 'SEC-02',
          expectedNodeRev: g0.nodeMap['SEC-02'].nodeRev,
          newContent: 'Relax SLA to 99.0% [KPI-01].'
        }
      ],
      editInstructions: { 'SEC-01': 'Specify concrete 24h retry TTL' }
    });

    assert.equal(r1.ok, false);
    assert.equal(r1.written, false);
    assert.equal(r1.backupPath, null);
    assert.equal(fs.existsSync(backupDir), false, 'failed file round must not create backupDir');
    assert.equal(r1.retrySlices.length, 1);
    assert.equal(r1.retrySlices[0].nodeId, 'SEC-01');
    assert.equal(r1.retrySlices[0].bridgeSentences, 2);
    assert.ok(r1.retrySlices[0].slicePrompt.includes('POLICY_AMBIGUITY_REJECTED'));
    assert.ok(r1.retrySlices[0].slicePrompt.includes('Specify concrete 24h retry TTL'));
    assert.ok(r1.blockedNodes.some((b) => b.nodeId === 'SEC-02' && b.code === 'HUMAN_LOCKED'));
    assert.equal(r1.retrySliceMap['SEC-02'], undefined, 'locked SLA node must not be offered as editable retry slice');

    // Round 2: SEC-04 injects Xiaohongshu markers causing PROFILE_DRIFT_LOCK_BYPASS affecting SEC-02
    // -> Retry slice MUST attribute to attempted SEC-04, never to untouched locked SEC-02
    const r2 = runner.runFileRound({
      filePath: prdPath,
      backupDir,
      patches: [{
        nodeId: 'SEC-04',
        expectedNodeRev: g0.nodeMap['SEC-04'].nodeRev,
        newContent: '注入小红书锚点 [HOOK-01][IMG-01][TAG-01]\n#好物推荐 #桌面改造'
      }]
    });

    assert.equal(r2.ok, false);
    assert.equal(r2.written, false);
    assert.equal(r2.rejected[0].code, 'PROFILE_DRIFT_LOCK_BYPASS');
    assert.equal(r2.retrySlices.length, 1);
    assert.equal(r2.retrySlices[0].nodeId, 'SEC-04');
    assert.equal(r2.retrySlices[0].bridgeSentences, 2);
    assert.ok(r2.retrySlices[0].slicePrompt.includes('PROFILE_DRIFT_LOCK_BYPASS'));
    assert.equal(tracker.getSliceConfig('SEC-02').totalFailures, 1, 'only direct Round 1 lock attempt counted, not Round 2 drift');

    // Round 3: agent uses fresh revs from retrySlices to update SEC-01 and SEC-04 cleanly on disk with backup
    const r3 = runner.runFileRound({
      filePath: prdPath,
      backupDir,
      patches: [
        {
          nodeId: 'SEC-01',
          expectedNodeRev: r1.retrySliceMap['SEC-01'].expectedNodeRev,
          newContent: 'Clients send a UUIDv4 Idempotency-Key header valid for 24 hours [REQ-01].'
        },
        {
          nodeId: 'SEC-04',
          expectedNodeRev: r2.retrySliceMap['SEC-04'].expectedNodeRev,
          newContent: 'Rollout starts with 5% canary traffic and expands to 25% after 24h [API-01].'
        }
      ]
    });

    assert.equal(r3.ok, true);
    assert.equal(r3.written, true);
    assert.equal(r3.profileId, 'prd-spec');
    assert.deepEqual(r3.retrySlices, []);
    assert.ok(r3.backupPath && fs.existsSync(r3.backupPath));
    assert.equal(tracker.getSliceConfig('SEC-01').bridgeSentences, 1);
    assert.equal(tracker.getSliceConfig('SEC-04').bridgeSentences, 1);

    const afterDisk = fs.readFileSync(prdPath, 'utf8');
    const gAfter = parseBeatGraph(afterDisk);
    assert.equal(gAfter.profileId, 'prd-spec');
    assert.equal(gAfter.nodeMap['SEC-02'].humanLocked, true);
    assert.equal(gAfter.nodeMap['SEC-03'].humanLocked, true);
    assert.ok(afterDisk.includes('valid for 24 hours [REQ-01]'));
    assert.ok(afterDisk.includes('expands to 25% after 24h [API-01]'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adapters 8: bin/agnes-patch.cjs enforces pure LF shebang invariant (zero CR bytes)', () => {
  const raw = fs.readFileSync(CLI_PATH);
  assert.equal(raw.includes(0x0d), false, 'bin/agnes-patch.cjs must contain zero CR (\\r) bytes');
  const text = raw.toString('utf8');
  assert.ok(text.startsWith('#!/usr/bin/env node\n'), 'bin/agnes-patch.cjs must start with pure LF Node shebang');
});
