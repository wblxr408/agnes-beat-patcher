'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { parseBeatGraph } = require('./beat-graph.cjs');
const { computeBlastRadius } = require('./blast-radius.cjs');
const { extractMinimalEditSlice, PatchFeedbackTracker } = require('./slice-extractor.cjs');
const { applyBeatPatches } = require('./patch-engine.cjs');
const { formatUnifiedDiff } = require('./diff.cjs');

const SLEEP_SAB = typeof SharedArrayBuffer === 'function' ? new SharedArrayBuffer(4) : null;
const SLEEP_VIEW = SLEEP_SAB ? new Int32Array(SLEEP_SAB) : null;

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sleepSync(ms) {
  const delay = Math.max(0, Math.floor(ms || 0));
  if (delay <= 0) return;
  if (SLEEP_VIEW && typeof Atomics !== 'undefined' && typeof Atomics.wait === 'function') {
    Atomics.wait(SLEEP_VIEW, 0, 0, delay);
    return;
  }
  const deadline = Date.now() + delay;
  while (Date.now() < deadline) {
    // Fallback only if SharedArrayBuffer is unavailable
  }
}

function isTransientRenameError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 'EPERM' || err.code === 'EBUSY') return true;
  if (process.platform === 'win32' && err.code === 'EACCES') return true;
  return false;
}

function writeAllSync(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) {
      throw new Error('Short write while flushing atomic temp file');
    }
    offset += written;
  }
}

/**
 * Writes raw bytes to `targetPath` atomically via sibling temp file + fsync + rename,
 * with bounded exponential backoff for Windows transient EPERM/EBUSY file-handle locks.
 */
function atomicWriteBufferSync(targetPath, dataBuffer, {
  mode = null,
  maxRetries = 6,
  baseDelayMs = 15,
  renameSyncImpl = fs.renameSync
} = {}) {
  const resolvedTarget = path.resolve(targetPath);
  const dir = path.dirname(resolvedTarget);
  fs.mkdirSync(dir, { recursive: true });

  let fileMode = mode;
  if (fileMode == null) {
    try {
      fileMode = fs.statSync(resolvedTarget).mode & 0o777;
    } catch {
      fileMode = 0o666;
    }
  }

  const baseName = path.basename(resolvedTarget);
  const tmpName = `.${baseName}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', fileMode);
    if (dataBuffer.length > 0) {
      writeAllSync(fd, dataBuffer);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    const attempts = Math.max(1, Math.floor(maxRetries));
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        renameSyncImpl(tmpPath, resolvedTarget);
        return resolvedTarget;
      } catch (err) {
        const canRetry = isTransientRenameError(err) && attempt + 1 < attempts;
        if (!canRetry) throw err;
        const delayMs = Math.min(250, baseDelayMs * (2 ** attempt));
        sleepSync(delayMs);
      }
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }

  return resolvedTarget;
}

function buildImmutableBackupPath(backupDir, targetFilePath, beforeSha256) {
  const resolvedBackupDir = path.resolve(backupDir);
  const baseName = path.basename(targetFilePath);
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const nonce = randomBytes(3).toString('hex');
  return path.join(resolvedBackupDir, `${baseName}.${stamp}.${beforeSha256.slice(0, 8)}.${nonce}.bak`);
}

/**
 * Production file adapter:
 * - Reads exact raw bytes (preserving UTF-8 BOM and CRLF/LF line endings verbatim)
 * - Runs `applyBeatPatches(raw, patches, options)`
 * - Generates a GNU unified diff via `formatUnifiedDiff`
 * - When `!dryRun && res.ok`:
 *   - Optionally writes an immutable timestamped `.bak` snapshot to `backupDir` first (atomic temp-rename + SHA-256 verification)
 *   - Atomically replaces `filePath` via write-temp-fsync-rename (with Windows EPERM/EBUSY retry)
 * - Returns `{ ...res, diff, written: !dryRun && res.ok, backupPath, filePath, dryRun, beforeSha256, afterSha256 }`
 */
function applyPatchesToFile({
  filePath,
  patches = [],
  options = {},
  dryRun = false,
  backupDir = null
} = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    const err = new Error('applyPatchesToFile requires a non-empty filePath');
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  if (!Array.isArray(patches)) {
    const err = new Error('applyPatchesToFile requires patches to be an array');
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }

  const resolvedFilePath = path.resolve(filePath);
  const rawBuffer = fs.readFileSync(resolvedFilePath);
  const beforeSha256 = sha256Buffer(rawBuffer);
  const rawText = rawBuffer.toString('utf8');

  const safeOptions = options && typeof options === 'object' ? options : {};
  const res = applyBeatPatches(rawText, patches, safeOptions);

  const diffFilename = typeof safeOptions.diffFilename === 'string' && safeOptions.diffFilename.trim()
    ? safeOptions.diffFilename
    : path.basename(resolvedFilePath);
  const diffContextLines = Number.isInteger(safeOptions.diffContextLines)
    ? safeOptions.diffContextLines
    : 3;

  const diff = res.ok
    ? formatUnifiedDiff(rawText, res.markdown, diffFilename, { contextLines: diffContextLines })
    : '';

  const isDryRun = Boolean(dryRun);
  const shouldWrite = !isDryRun && res.ok;

  const nextBuffer = res.ok
    ? (res.markdown === rawText ? rawBuffer : Buffer.from(res.markdown, 'utf8'))
    : rawBuffer;
  const afterSha256 = sha256Buffer(nextBuffer);

  let backupPath = null;
  if (shouldWrite) {
    if (backupDir !== null && backupDir !== undefined) {
      if (typeof backupDir !== 'string' || backupDir.trim() === '') {
        const err = new Error('backupDir must be a non-empty directory path when provided');
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }
      backupPath = buildImmutableBackupPath(backupDir, resolvedFilePath, beforeSha256);
      atomicWriteBufferSync(backupPath, rawBuffer);
      const verifiedBackupSha = sha256Buffer(fs.readFileSync(backupPath));
      if (verifiedBackupSha !== beforeSha256) {
        const err = new Error(`Backup checksum verification failed for "${backupPath}"`);
        err.code = 'BACKUP_VERIFICATION_FAILED';
        err.backupPath = backupPath;
        throw err;
      }
    }

    try {
      atomicWriteBufferSync(resolvedFilePath, nextBuffer);
    } catch (err) {
      if (backupPath) err.backupPath = backupPath;
      throw err;
    }
  }

  return {
    ...res,
    filePath: resolvedFilePath,
    diff,
    written: shouldWrite,
    dryRun: isDryRun,
    backupPath,
    beforeSha256,
    afterSha256
  };
}

/**
 * Verifies an immutable backup file exists and atomically restores `targetPath`
 * with post-write SHA-256 verification.
 */
function restoreFromBackup({
  backupPath,
  targetPath,
  expectedSha256 = null
} = {}) {
  if (typeof backupPath !== 'string' || backupPath.trim() === '') {
    const err = new Error('restoreFromBackup requires a non-empty backupPath');
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    const err = new Error('restoreFromBackup requires a non-empty targetPath');
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }

  const resolvedBackup = path.resolve(backupPath);
  const resolvedTarget = path.resolve(targetPath);

  let stat;
  try {
    stat = fs.statSync(resolvedBackup);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const notFound = new Error(`Backup file not found: "${resolvedBackup}"`);
      notFound.code = 'BACKUP_NOT_FOUND';
      notFound.backupPath = resolvedBackup;
      throw notFound;
    }
    throw err;
  }

  if (!stat.isFile()) {
    const invalid = new Error(`Backup path is not a regular file: "${resolvedBackup}"`);
    invalid.code = 'INVALID_BACKUP';
    invalid.backupPath = resolvedBackup;
    throw invalid;
  }

  const backupBuffer = fs.readFileSync(resolvedBackup);
  const backupSha256 = sha256Buffer(backupBuffer);

  if (expectedSha256 !== null && expectedSha256 !== undefined) {
    const normalizedExpected = String(expectedSha256).trim().toLowerCase();
    if (normalizedExpected !== backupSha256) {
      const mismatch = new Error(`Backup SHA-256 mismatch (expected ${normalizedExpected}, actual ${backupSha256})`);
      mismatch.code = 'BACKUP_CHECKSUM_MISMATCH';
      mismatch.expectedSha256 = normalizedExpected;
      mismatch.actualSha256 = backupSha256;
      throw mismatch;
    }
  }

  atomicWriteBufferSync(resolvedTarget, backupBuffer);

  const restoredBuffer = fs.readFileSync(resolvedTarget);
  const restoredSha256 = sha256Buffer(restoredBuffer);
  if (restoredSha256 !== backupSha256 || restoredBuffer.length !== backupBuffer.length) {
    const err = new Error(`Restored file SHA-256 verification failed for "${resolvedTarget}"`);
    err.code = 'RESTORE_VERIFICATION_FAILED';
    err.expectedSha256 = backupSha256;
    err.actualSha256 = restoredSha256;
    throw err;
  }

  return {
    ok: true,
    backupPath: resolvedBackup,
    targetPath: resolvedTarget,
    bytes: restoredBuffer.length,
    sha256: restoredSha256,
    verified: true
  };
}

function normalizeRunRoundArgs(markdownOrReq, patchesArg, roundOptsArg) {
  if (markdownOrReq && typeof markdownOrReq === 'object' && typeof markdownOrReq.markdown === 'string') {
    const { markdown, patches = [], ...rest } = markdownOrReq;
    return { markdown, patches, roundOpts: rest };
  }
  return {
    markdown: markdownOrReq,
    patches: Array.isArray(patchesArg) ? patchesArg : [],
    roundOpts: roundOptsArg && typeof roundOptsArg === 'object' ? roundOptsArg : {}
  };
}

function mergeLockIds(baseLocks, roundLocks, replaceLocks) {
  const base = replaceLocks ? [] : baseLocks;
  const extra = Array.isArray(roundLocks) ? roundLocks : [];
  return [...new Set([...base, ...extra].filter((id) => typeof id === 'string' && id.trim() !== ''))];
}

function buildRetrySlices(markdown, patches, res, effectiveOpts, tracker, sliceOpts = {}) {
  if (res.ok) {
    return { retrySlices: [], retrySliceMap: {}, blockedNodes: [] };
  }

  const rejectedList = Array.isArray(res.rejected) ? res.rejected : [];
  const blockedNodes = [];
  const blockedSeen = new Set();
  const retryTargetIds = [];
  const retryTargetSet = new Set();
  const reasonsByNode = new Map();

  const pushBlocked = (entry) => {
    const key = `${entry.nodeId || ''}:${entry.code || ''}`;
    if (blockedSeen.has(key)) return;
    blockedSeen.add(key);
    blockedNodes.push(entry);
  };

  const addReason = (nid, rej) => {
    let list = reasonsByNode.get(nid);
    if (!list) {
      list = [];
      reasonsByNode.set(nid, list);
    }
    list.push(rej);
  };

  const addRetryTarget = (nid, rej) => {
    if (!nid) return;
    if (!retryTargetSet.has(nid)) {
      retryTargetSet.add(nid);
      retryTargetIds.push(nid);
    }
    if (rej) addReason(nid, rej);
  };

  let currentGraph = null;
  try {
    currentGraph = parseBeatGraph(markdown, {
      profile: effectiveOpts.profile,
      lockedNodeIds: effectiveOpts.lockedNodeIds,
      anchorPrefixes: effectiveOpts.anchorPrefixes,
      autoLockApprovedSections: effectiveOpts.autoLockApprovedSections,
      lockAcceptanceSections: effectiveOpts.lockAcceptanceSections
    });
  } catch {
    currentGraph = null;
  }

  const includeLockedSlices = Boolean(sliceOpts.includeLockedSlices);
  const patchTargetIds = [];
  const seenPatchTargets = new Set();
  if (Array.isArray(patches)) {
    for (const p of patches) {
      if (p && typeof p === 'object' && typeof p.nodeId === 'string' && p.nodeId && !seenPatchTargets.has(p.nodeId)) {
        seenPatchTargets.add(p.nodeId);
        patchTargetIds.push(p.nodeId);
      }
    }
  }

  for (const rej of rejectedList) {
    if (!rej) continue;
    if (Array.isArray(rej.attemptedNodeIds) && rej.attemptedNodeIds.length > 0) {
      for (const tid of rej.attemptedNodeIds) {
        addRetryTarget(tid, rej);
      }
      continue;
    }

    if (rej.code === 'HUMAN_LOCKED') {
      pushBlocked({ nodeId: rej.nodeId || null, code: rej.code, detail: rej.detail });
      if (includeLockedSlices && rej.nodeId) {
        addRetryTarget(rej.nodeId, rej);
      }
      continue;
    }

    if (rej.code === 'NODE_NOT_FOUND') {
      pushBlocked({ nodeId: rej.nodeId || null, code: rej.code, detail: rej.detail });
      continue;
    }

    if (rej.nodeId) {
      addRetryTarget(rej.nodeId, rej);
    } else {
      // Document-wide rejection (e.g., INVALID_PATCH / POST_PATCH_PARSE_ERROR): attach to attempted targets
      for (const tid of patchTargetIds) {
        addRetryTarget(tid, rej);
      }
    }
  }

  const retrySlices = [];
  const retrySliceMap = {};

  for (const nid of retryTargetIds) {
    const node = currentGraph && currentGraph.nodeMap ? currentGraph.nodeMap[nid] : null;
    if (!node) {
      pushBlocked({
        nodeId: nid,
        code: 'NODE_UNSLICEABLE',
        detail: `Node "${nid}" is not addressable in the current document graph`
      });
      continue;
    }
    if (node.humanLocked && !includeLockedSlices && !effectiveOpts.allowUnlockOverride) {
      pushBlocked({
        nodeId: nid,
        code: 'HUMAN_LOCKED',
        detail: `节点 ${nid} 已被锁定，不生成 Agent 重试切片`
      });
      continue;
    }

    const perNodeInstruction = sliceOpts.editInstructions && typeof sliceOpts.editInstructions === 'object'
      ? sliceOpts.editInstructions[nid]
      : undefined;
    const editInstruction = perNodeInstruction !== undefined
      ? perNodeInstruction
      : (typeof sliceOpts.editInstruction === 'string' ? sliceOpts.editInstruction : '');

    const slice = extractMinimalEditSlice(currentGraph, nid, {
      writerPacket: sliceOpts.writerPacket || null,
      editInstruction,
      feedbackTracker: tracker
    });
    const enriched = {
      ...slice,
      reasons: reasonsByNode.get(nid) || [],
      trackerState: tracker.getSliceConfig(nid)
    };
    retrySlices.push(enriched);
    retrySliceMap[nid] = enriched;
  }

  return { retrySlices, retrySliceMap, blockedNodes };
}

/**
 * Reusable high-level pipeline adapter for multi-round agent editing loops.
 * Shares a single `PatchFeedbackTracker` across iterations and automatically generates
 * ready-to-feed minimal edit slices (with fresh CAS revs, expanded neighbor bridges,
 * and rejection guidance) whenever a batch fails or conflicts.
 */
function createBatchPatchRunner({
  profile = 'auto',
  feedbackTracker = null,
  lockedNodeIds = [],
  anchorPrefixes = null,
  autoLockApprovedSections = true,
  lockAcceptanceSections = false,
  bannedPhrases = undefined,
  warningPhrases = undefined,
  strictWarnings = false,
  strictRhythm = false,
  enforceRhythm = true,
  validRefIds = null,
  allowUnlockOverride = false
} = {}) {
  const tracker = feedbackTracker || new PatchFeedbackTracker();
  const baseLockedNodeIds = Array.isArray(lockedNodeIds)
    ? [...new Set(lockedNodeIds.filter((id) => typeof id === 'string' && id.trim() !== ''))]
    : [];

  let roundCount = 0;
  const history = [];

  function resolveRoundOptions(roundOpts = {}) {
    return {
      profile: roundOpts.profile !== undefined ? roundOpts.profile : profile,
      lockedNodeIds: mergeLockIds(baseLockedNodeIds, roundOpts.lockedNodeIds, Boolean(roundOpts.replaceLockedNodeIds)),
      anchorPrefixes: roundOpts.anchorPrefixes !== undefined ? roundOpts.anchorPrefixes : anchorPrefixes,
      autoLockApprovedSections: roundOpts.autoLockApprovedSections !== undefined
        ? roundOpts.autoLockApprovedSections
        : autoLockApprovedSections,
      lockAcceptanceSections: roundOpts.lockAcceptanceSections !== undefined
        ? roundOpts.lockAcceptanceSections
        : lockAcceptanceSections,
      bannedPhrases: roundOpts.bannedPhrases !== undefined ? roundOpts.bannedPhrases : bannedPhrases,
      warningPhrases: roundOpts.warningPhrases !== undefined ? roundOpts.warningPhrases : warningPhrases,
      strictWarnings: roundOpts.strictWarnings !== undefined ? roundOpts.strictWarnings : strictWarnings,
      strictRhythm: roundOpts.strictRhythm !== undefined ? roundOpts.strictRhythm : strictRhythm,
      enforceRhythm: roundOpts.enforceRhythm !== undefined ? roundOpts.enforceRhythm : enforceRhythm,
      validRefIds: roundOpts.validRefIds !== undefined ? roundOpts.validRefIds : validRefIds,
      allowUnlockOverride: roundOpts.allowUnlockOverride !== undefined
        ? roundOpts.allowUnlockOverride
        : allowUnlockOverride,
      feedbackTracker: tracker
    };
  }

  function recordRoundHistory(entry) {
    history.push(entry);
  }

  function runRound(markdownOrReq, patchesArg, roundOptsArg) {
    const { markdown, patches, roundOpts } = normalizeRunRoundArgs(markdownOrReq, patchesArg, roundOptsArg);
    roundCount += 1;
    const round = roundCount;

    const effectiveOpts = resolveRoundOptions(roundOpts);
    const res = applyBeatPatches(markdown, patches, effectiveOpts);
    const diff = res.ok
      ? formatUnifiedDiff(markdown, res.markdown, roundOpts.diffFilename || 'document.md', {
          contextLines: Number.isInteger(roundOpts.diffContextLines) ? roundOpts.diffContextLines : 3
        })
      : '';

    const { retrySlices, retrySliceMap, blockedNodes } = buildRetrySlices(
      markdown,
      patches,
      res,
      effectiveOpts,
      tracker,
      roundOpts
    );

    recordRoundHistory({
      round,
      ok: res.ok,
      profileId: res.profileId,
      beforeDocRev: res.beforeDocRev || res.docRev,
      docRev: res.docRev,
      appliedNodeIds: (res.applied || []).map((a) => a.nodeId),
      rejectedCodes: (res.rejected || []).map((r) => r.code),
      retryNodeIds: retrySlices.map((s) => s.nodeId),
      blockedNodeIds: blockedNodes.map((b) => b.nodeId).filter(Boolean)
    });

    return {
      ...res,
      round,
      diff,
      retrySlices,
      retrySliceMap,
      blockedNodes,
      trackerSnapshot: tracker.snapshot()
    };
  }

  function runFileRound({
    filePath,
    patches = [],
    dryRun = false,
    backupDir = null,
    ...roundOpts
  } = {}) {
    roundCount += 1;
    const round = roundCount;

    const effectiveOpts = resolveRoundOptions(roundOpts);
    const fileRes = applyPatchesToFile({
      filePath,
      patches,
      options: {
        ...effectiveOpts,
        ...(roundOpts.diffFilename ? { diffFilename: roundOpts.diffFilename } : {}),
        ...(Number.isInteger(roundOpts.diffContextLines) ? { diffContextLines: roundOpts.diffContextLines } : {})
      },
      dryRun,
      backupDir
    });

    const { retrySlices, retrySliceMap, blockedNodes } = buildRetrySlices(
      fileRes.markdown,
      patches,
      fileRes,
      effectiveOpts,
      tracker,
      roundOpts
    );

    recordRoundHistory({
      round,
      filePath: fileRes.filePath,
      ok: fileRes.ok,
      written: fileRes.written,
      dryRun: fileRes.dryRun,
      backupPath: fileRes.backupPath,
      profileId: fileRes.profileId,
      beforeDocRev: fileRes.beforeDocRev || fileRes.docRev,
      docRev: fileRes.docRev,
      appliedNodeIds: (fileRes.applied || []).map((a) => a.nodeId),
      rejectedCodes: (fileRes.rejected || []).map((r) => r.code),
      retryNodeIds: retrySlices.map((s) => s.nodeId),
      blockedNodeIds: blockedNodes.map((b) => b.nodeId).filter(Boolean)
    });

    return {
      ...fileRes,
      round,
      retrySlices,
      retrySliceMap,
      blockedNodes,
      trackerSnapshot: tracker.snapshot()
    };
  }

  function extractSlice(markdownOrGraph, nodeId, sliceOpts = {}) {
    const effectiveOpts = resolveRoundOptions(sliceOpts);
    const graph = typeof markdownOrGraph === 'string'
      ? parseBeatGraph(markdownOrGraph, {
          profile: effectiveOpts.profile,
          lockedNodeIds: effectiveOpts.lockedNodeIds,
          anchorPrefixes: effectiveOpts.anchorPrefixes,
          autoLockApprovedSections: effectiveOpts.autoLockApprovedSections,
          lockAcceptanceSections: effectiveOpts.lockAcceptanceSections
        })
      : markdownOrGraph;

    return extractMinimalEditSlice(graph, nodeId, {
      writerPacket: sliceOpts.writerPacket || null,
      editInstruction: sliceOpts.editInstruction || '',
      bridgeSentences: sliceOpts.bridgeSentences ?? null,
      feedbackTracker: tracker,
      rejectionGuidance: sliceOpts.rejectionGuidance ?? null
    });
  }

  function planBlastSlices(markdown, changedRefs = [], opts = {}) {
    const effectiveOpts = resolveRoundOptions(opts);
    const graph = parseBeatGraph(markdown, {
      profile: effectiveOpts.profile,
      lockedNodeIds: effectiveOpts.lockedNodeIds,
      anchorPrefixes: effectiveOpts.anchorPrefixes,
      autoLockApprovedSections: effectiveOpts.autoLockApprovedSections,
      lockAcceptanceSections: effectiveOpts.lockAcceptanceSections
    });
    const blast = computeBlastRadius(graph, changedRefs, {
      demoToAssets: opts.demoToAssets || {},
      relationMap: opts.relationMap || {},
      directed: Boolean(opts.directed),
      alwaysCheckHeaderOnHeroAsset: opts.alwaysCheckHeaderOnHeroAsset !== false,
      heroAnchorPrefixes: opts.heroAnchorPrefixes ?? null,
      heroAnchorIds: opts.heroAnchorIds ?? null
    });

    const slices = [];
    const lockedImpacted = [];
    for (const impacted of blast.impactedNodes) {
      if (impacted.humanLocked && !opts.includeLockedSlices) {
        lockedImpacted.push(impacted);
        continue;
      }
      const perNodeInstruction = opts.editInstructions && typeof opts.editInstructions === 'object'
        ? opts.editInstructions[impacted.nodeId]
        : undefined;
      const editInstruction = perNodeInstruction !== undefined
        ? perNodeInstruction
        : (opts.editInstruction || '');
      slices.push(extractMinimalEditSlice(graph, impacted.nodeId, {
        writerPacket: opts.writerPacket || null,
        editInstruction,
        feedbackTracker: tracker
      }));
    }

    return {
      profileId: graph.profileId,
      docRev: graph.docRev,
      blast,
      slices,
      lockedImpacted
    };
  }

  return {
    runRound,
    runFileRound,
    extractSlice,
    planBlastSlices,
    getFeedbackTracker: () => tracker,
    getTrackerSnapshot: () => tracker.snapshot(),
    getHistory: () => history.map((entry) => ({ ...entry })),
    reset: () => {
      tracker.reset();
      roundCount = 0;
      history.length = 0;
    }
  };
}

module.exports = {
  applyPatchesToFile,
  restoreFromBackup,
  createBatchPatchRunner,
  _internal: {
    atomicWriteBufferSync,
    sha256Buffer
  }
};
