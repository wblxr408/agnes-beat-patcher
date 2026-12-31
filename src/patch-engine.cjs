'use strict';
const {
  parseBeatGraph,
  renderBeatGraph,
  extractAnchors,
  revHash,
  matchFenceOpen,
  isFenceClose,
  extractExplicitNodeId,
  isSectionNodeKind,
  CALLOUT_OPEN_RE,
  CALLOUT_CLOSE_RE
} = require('./beat-graph.cjs');
const { detectDocumentProfile } = require('./profiles.cjs');
const { summarizeRejections } = require('./slice-extractor.cjs');

const INVISIBLE_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\u00AD\uFEFF]/g;
const LINE_BREAK_RE = /[\r\n\u2028\u2029]/;
const WECHAT_STRUCTURAL_HEADING_RE = /^[ ]{0,3}(?:#{2,3}(?:[ \t]|$)|##\s*(?:候选标题|封面文案|正文|自检))/;
const GENERIC_STRUCTURAL_HEADING_RE = /^[ ]{0,3}#{1,4}(?:[ \t]|$)/;

/**
 * Normalizes text for policy / forbidden-phrase checking:
 * Unicode NFKC folding + stripping invisible formatting / zero-width / soft-hyphen characters.
 */
function normalizeForPolicyCheck(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(INVISIBLE_FORMAT_RE, '');
}

function stripBoundaryBlankLines(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesPolicyPhrase(normalizedText, entry, caseInsensitive = false) {
  const haystack = caseInsensitive ? normalizedText.toLowerCase() : normalizedText;
  const needle = caseInsensitive ? entry.normalized.toLowerCase() : entry.normalized;
  if (!needle) return false;
  if (/^[a-z0-9_-]+$/i.test(needle)) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(needle)}(?![A-Za-z0-9_])`, caseInsensitive ? 'i' : '');
    return re.test(normalizedText);
  }
  return haystack.includes(needle);
}

/**
 * Checks patch content for structural boundary violations:
 * - Unfenced/unescaped structural headings at line start (profile-aware)
 * - Unclosed fenced code blocks (and unclosed Feishu callout blocks when active)
 * - YAML frontmatter delimiter at byte 0 of the document
 */
function findStructuralBoundaryViolation(content, node, profile, rawSource = '') {
  const normalized = String(content ?? '').replace(/\r\n/g, '\n');

  if (node.kind === 'title') {
    if (LINE_BREAK_RE.test(normalized)) {
      return {
        reason: 'NEWLINE_IN_TITLE',
        detail: `标题节点 ${node.nodeId} 的新内容禁止包含换行符`
      };
    }
    return null;
  }

  const lines = normalized.split('\n');
  const isAtDocStart = node.nodeStart === 0 || (node.nodeStart === 1 && typeof rawSource === 'string' && rawSource.startsWith('\uFEFF'));
  if (isAtDocStart && lines.length > 0 && /^\uFEFF?---[ \t]*$/.test(lines[0])) {
    return {
      reason: 'FRONTMATTER_INJECTION',
      line: 1,
      detail: `节点 ${node.nodeId} 位于文首，禁止以 YAML frontmatter 分隔线 "---" 开头`
    };
  }

  const isWechat = !profile || profile.parserMode === 'wechat-draft';
  const headingRe = isWechat ? WECHAT_STRUCTURAL_HEADING_RE : GENERIC_STRUCTURAL_HEADING_RE;
  const checkCallouts = Boolean(profile && profile.calloutBlocks);

  let fence = null;
  let inCallout = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      continue;
    }
    if (checkCallouts) {
      if (inCallout) {
        if (CALLOUT_CLOSE_RE.test(line)) inCallout = false;
        continue;
      }
      if (CALLOUT_OPEN_RE.test(line)) {
        inCallout = true;
        continue;
      }
    }
    if (headingRe.test(line)) {
      return {
        reason: 'STRUCTURAL_HEADING_INJECTION',
        line: i + 1,
        detail: isWechat
          ? `节点 ${node.nodeId} 新内容第 ${i + 1} 行包含未转义/未围栏的结构级标题（H2/H3），禁止通过正文注入新节点边界`
          : `节点 ${node.nodeId} 新内容第 ${i + 1} 行包含未转义/未围栏的结构级标题（H1-H4），禁止通过正文注入新节点边界`
      };
    }
  }

  if (fence) {
    return {
      reason: 'UNCLOSED_CODE_FENCE',
      detail: `节点 ${node.nodeId} 新内容包含未闭合的代码围栏（${fence.char.repeat(fence.len)}），可能破坏后续节点边界`
    };
  }

  if (inCallout) {
    return {
      reason: 'UNCLOSED_CALLOUT_BLOCK',
      detail: `节点 ${node.nodeId} 新内容包含未闭合的 Callout 区块（:::），可能破坏后续节点边界`
    };
  }

  return null;
}

/**
 * Checks mobile rhythm constraints (e.g., Xiaohongshu concise paragraph & title pacing).
 */
function evaluateRhythmConstraints(text, node, profile, { strictRhythm = false, enforceRhythm = true } = {}) {
  if (!enforceRhythm || !profile || !profile.rhythm) {
    return { violation: null, warnings: [] };
  }
  const rhythm = profile.rhythm;
  const warnings = [];
  const normalized = normalizeForPolicyCheck(text).replace(/\r\n/g, '\n');

  if (node.kind === 'title' && rhythm.maxTitleChars) {
    const cleanLen = normalized.replace(/\[[A-Z]+-[A-Za-z0-9_-]+\]/g, '').trim().length;
    if (cleanLen > rhythm.maxTitleChars) {
      const detail = `标题节点 ${node.nodeId} 长度 ${cleanLen} 字超过移动端建议上限 ${rhythm.maxTitleChars} 字`;
      if (strictRhythm) {
        return { violation: { field: 'newContent', detail }, warnings };
      }
      warnings.push({
        nodeId: node.nodeId,
        code: 'POLICY_WARNING_RHYTHM',
        field: 'newContent',
        detail
      });
    }
    return { violation: null, warnings };
  }

  if (isSectionNodeKind(node.kind)) {
    const lines = normalized.split('\n');
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (fence) {
        if (isFenceClose(line, fence)) fence = null;
        continue;
      }
      const opened = matchFenceOpen(line);
      if (opened) {
        fence = opened;
        continue;
      }
      const visibleLen = line.replace(/\[[A-Z]+-[A-Za-z0-9_-]+\]/g, '').trim().length;
      if (rhythm.hardMaxParagraphChars && visibleLen > rhythm.hardMaxParagraphChars) {
        return {
          violation: {
            field: 'newContent',
            line: i + 1,
            detail: `节点 ${node.nodeId} 第 ${i + 1} 段长度 ${visibleLen} 字超过移动端单段硬上限 ${rhythm.hardMaxParagraphChars} 字，请分段以保证阅读节奏`
          },
          warnings
        };
      }
      if (rhythm.warnParagraphChars && visibleLen > rhythm.warnParagraphChars) {
        const detail = `节点 ${node.nodeId} 第 ${i + 1} 段长度 ${visibleLen} 字超过移动端建议单段长度 ${rhythm.warnParagraphChars} 字`;
        if (strictRhythm) {
          return { violation: { field: 'newContent', line: i + 1, detail }, warnings };
        }
        warnings.push({
          nodeId: node.nodeId,
          code: 'POLICY_WARNING_RHYTHM',
          field: 'newContent',
          line: i + 1,
          detail
        });
      }
    }
  }

  return { violation: null, warnings };
}

/**
 * Verifies post-patch AST invariants against pre-patch snapshot:
 * - Node inventory, order, IDs, and kinds remain unchanged
 * - All locked nodes (and all untouched nodes) keep exact identity, content, heading, and revision
 * - All patched nodes match their committed revision
 */
function verifyPostPatchInvariants(beforeSnapshot, nextGraph, patchedSet, expectedAfterRevs, allowUnlockOverride) {
  const violations = [];

  if (nextGraph.nodes.length !== beforeSnapshot.length) {
    violations.push({
      nodeId: null,
      code: 'POST_PATCH_INVARIANT_VIOLATION',
      detail: `补丁后节点数量发生变化（预期 ${beforeSnapshot.length}，实际 ${nextGraph.nodes.length}），已原子回滚`
    });
  }

  for (let i = 0; i < beforeSnapshot.length; i++) {
    const before = beforeSnapshot[i];
    const afterAtIdx = nextGraph.nodes[i];
    const afterById = nextGraph.nodeMap[before.nodeId];

    if (!afterAtIdx || afterAtIdx.nodeId !== before.nodeId || afterAtIdx.kind !== before.kind) {
      violations.push({
        nodeId: before.nodeId,
        code: 'POST_PATCH_INVARIANT_VIOLATION',
        detail: `补丁后节点位置或身份发生偏移（索引 ${i} 预期 ${before.nodeId}/${before.kind}，实际 ${afterAtIdx ? `${afterAtIdx.nodeId}/${afterAtIdx.kind}` : '缺失'}），已原子回滚`
      });
      continue;
    }

    if (!afterById) {
      violations.push({
        nodeId: before.nodeId,
        code: 'POST_PATCH_INVARIANT_VIOLATION',
        detail: `补丁后节点 ${before.nodeId} 丢失，已原子回滚`
      });
      continue;
    }

    const isPatched = patchedSet.has(before.nodeId);
    if (before.humanLocked && (!isPatched || !allowUnlockOverride)) {
      if (
        !afterById.humanLocked ||
        afterById.nodeRev !== before.nodeRev ||
        afterById.heading !== before.heading ||
        afterById.content !== before.content
      ) {
        violations.push({
          nodeId: before.nodeId,
          code: 'LOCKED_NODE_INTEGRITY_VIOLATION',
          expectedNodeRev: before.nodeRev,
          currentNodeRev: afterById.nodeRev,
          detail: `人工锁定节点 ${before.nodeId} 在补丁后身份或修订号异常变更，已原子回滚`
        });
      }
      continue;
    }

    if (!isPatched) {
      if (
        afterById.nodeRev !== before.nodeRev ||
        afterById.heading !== before.heading ||
        afterById.content !== before.content
      ) {
        violations.push({
          nodeId: before.nodeId,
          code: 'POST_PATCH_INVARIANT_VIOLATION',
          expectedNodeRev: before.nodeRev,
          currentNodeRev: afterById.nodeRev,
          detail: `未修改节点 ${before.nodeId} 在补丁后发生非预期变化，已原子回滚`
        });
      }
    } else {
      const expectedRev = expectedAfterRevs.get(before.nodeId);
      if (afterById.nodeRev !== expectedRev) {
        violations.push({
          nodeId: before.nodeId,
          code: 'POST_PATCH_INVARIANT_VIOLATION',
          expectedNodeRev: expectedRev,
          currentNodeRev: afterById.nodeRev,
          detail: `已修改节点 ${before.nodeId} 重解析后修订号不一致（预期 ${expectedRev}，实际 ${afterById.nodeRev}），已原子回滚`
        });
      }
    }
  }

  return violations;
}

function groupRejectionsByNode(rejected) {
  const byNode = new Map();
  const docWide = [];
  if (!Array.isArray(rejected)) return { byNode, docWide };
  for (let i = 0; i < rejected.length; i++) {
    const r = rejected[i];
    if (!r) continue;
    if (r.nodeId) {
      let bucket = byNode.get(r.nodeId);
      if (!bucket) {
        bucket = [];
        byNode.set(r.nodeId, bucket);
      }
      bucket.push(r);
    } else {
      docWide.push(r);
    }
  }
  return { byNode, docWide };
}

function recordFeedbackIfProvided(feedbackTracker, result, patches, { attributeToAttemptedTargets = false } = {}) {
  if (!feedbackTracker || typeof feedbackTracker.recordPatchResult !== 'function') return;
  if (result.ok) {
    for (const item of result.applied || []) {
      feedbackTracker.recordPatchResult(item.nodeId, result);
    }
    return;
  }

  const maxGuidancePerTarget =
    Number.isInteger(feedbackTracker.maxGuidanceItems) && feedbackTracker.maxGuidanceItems > 0
      ? feedbackTracker.maxGuidanceItems
      : 5;

  // Transaction rollbacks (e.g. profile drift or post-patch structural invariant violations)
  // attribute failure guidance to the attempted patch target node(s), never to untouched locked nodes.
  if (attributeToAttemptedTargets && Array.isArray(patches)) {
    const attemptedIds = [];
    const seenAttempted = new Set();
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      if (p && p.nodeId && !seenAttempted.has(p.nodeId)) {
        seenAttempted.add(p.nodeId);
        attemptedIds.push(p.nodeId);
      }
    }
    if (attemptedIds.length > 0) {
      const rollbackSummary = summarizeRejections(result.rejected, maxGuidancePerTarget);
      for (let i = 0; i < attemptedIds.length; i++) {
        feedbackTracker.recordPatchResult(attemptedIds[i], result, rollbackSummary);
      }
      return;
    }
  }

  const { byNode, docWide } = groupRejectionsByNode(result.rejected);
  // Pre-aggregate doc-wide rejection counts and bounded top-K guidance ONCE in O(N)
  const docWideSummary = docWide.length > 0
    ? summarizeRejections(docWide, maxGuidancePerTarget)
    : null;
  const docWideResult = docWide.length > 0
    ? { ...result, rejected: docWide }
    : null;

  if (byNode.size > 0) {
    for (const [nid, nodeRejections] of byNode.entries()) {
      const nodeSummary = summarizeRejections(nodeRejections, maxGuidancePerTarget);
      feedbackTracker.recordPatchResult(nid, { ...result, rejected: nodeRejections }, nodeSummary);
    }
    if (docWideSummary && Array.isArray(patches)) {
      const seenPatched = new Set();
      for (let i = 0; i < patches.length; i++) {
        const p = patches[i];
        if (p && p.nodeId && !byNode.has(p.nodeId) && !seenPatched.has(p.nodeId)) {
          seenPatched.add(p.nodeId);
          feedbackTracker.recordPatchResult(p.nodeId, docWideResult, docWideSummary);
        }
      }
    }
    return;
  }

  if (Array.isArray(patches)) {
    const seenFailed = new Set();
    const fallbackResult = docWideResult || result;
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      if (p && p.nodeId && !seenFailed.has(p.nodeId)) {
        seenFailed.add(p.nodeId);
        feedbackTracker.recordPatchResult(p.nodeId, fallbackResult, docWideSummary);
      }
    }
  }
}

/**
 * Atomic CAS Optimistic-Concurrency Beat/Section Patcher with Human-Lock Guard (A2AB-06),
 * profile-aware structural boundary protection, normalized policy & rhythm audit,
 * optional PatchFeedbackTracker updates, and post-patch invariant rollback.
 */
function applyBeatPatches(markdown, patches = [], {
  lockedNodeIds = [],
  profile = 'auto',
  anchorPrefixes = null,
  autoLockApprovedSections = true,
  lockAcceptanceSections = false,
  bannedPhrases = undefined,
  warningPhrases = undefined,
  strictWarnings = false,
  strictRhythm = false,
  enforceRhythm = true,
  validRefIds = null,
  allowUnlockOverride = false,
  feedbackTracker = null
} = {}) {
  let graph;
  try {
    graph = parseBeatGraph(markdown, {
      lockedNodeIds,
      profile,
      anchorPrefixes,
      autoLockApprovedSections,
      lockAcceptanceSections
    });
  } catch (err) {
    if (err && err.code === 'DUPLICATE_EXPLICIT_ID') {
      const failRes = {
        ok: false,
        docRev: null,
        profileId: null,
        applied: [],
        rejected: [{
          nodeId: err.nodeId || null,
          code: 'DUPLICATE_EXPLICIT_ID',
          lines: err.lines || [],
          detail: err.message
        }],
        warnings: [],
        markdown
      };
      recordFeedbackIfProvided(feedbackTracker, failRes, patches);
      return failRes;
    }
    throw err;
  }

  const activeProfile = graph.profile;
  const beforeDocRev = graph.docRev;
  const beforeSnapshot = graph.nodes.map((n) => ({
    nodeId: n.nodeId,
    kind: n.kind,
    heading: n.heading,
    content: n.content,
    nodeRev: n.nodeRev,
    humanLocked: Boolean(n.humanLocked),
    autoLocked: Boolean(n.autoLocked)
  }));

  if (!patches || patches.length === 0) {
    return {
      ok: true,
      beforeDocRev,
      docRev: beforeDocRev,
      profileId: graph.profileId,
      applied: [],
      rejected: [],
      warnings: [],
      markdown: renderBeatGraph(graph)
    };
  }

  const effectiveBannedPhrases = bannedPhrases !== undefined
    ? bannedPhrases
    : (activeProfile && Array.isArray(activeProfile.bannedPhrases) ? activeProfile.bannedPhrases : []);
  const effectiveWarningPhrases = warningPhrases !== undefined
    ? warningPhrases
    : (activeProfile && Array.isArray(activeProfile.warningPhrases) ? activeProfile.warningPhrases : []);
  const warningCaseInsensitive = Boolean(activeProfile && activeProfile.warningCaseInsensitive);

  const normalizedBans = (effectiveBannedPhrases || [])
    .map((phrase) => ({ raw: phrase, normalized: normalizeForPolicyCheck(phrase) }))
    .filter((entry) => entry.normalized.length > 0);
  const normalizedWarnings = (effectiveWarningPhrases || [])
    .map((phrase) => ({ raw: phrase, normalized: normalizeForPolicyCheck(phrase) }))
    .filter((entry) => entry.normalized.length > 0);

  const anchorOpts = { anchorPrefixes: graph.anchorPrefixes };
  const explicitIdPrefixes = activeProfile ? activeProfile.explicitIdPrefixes : ['BEAT'];

  const rejected = [];
  const warnings = [];
  const prepared = [];
  const seenTargets = new Set();

  // Pre-validate EVERY patch atomically before mutating (all-or-nothing transaction)
  for (const p of patches) {
    if (!p || typeof p !== 'object') {
      rejected.push({ nodeId: null, code: 'INVALID_PATCH', detail: '补丁项必须为对象' });
      continue;
    }
    const node = graph.nodeMap[p.nodeId];
    if (!node) {
      rejected.push({ nodeId: p.nodeId, code: 'NODE_NOT_FOUND', detail: `节点 ${p.nodeId} 不存在` });
      continue;
    }
    if (seenTargets.has(p.nodeId)) {
      rejected.push({ nodeId: p.nodeId, code: 'DUPLICATE_TARGET_IN_BATCH', detail: `同一批次重复修改 ${p.nodeId}` });
      continue;
    }
    seenTargets.add(p.nodeId);

    // A2AB-06: Human lock protection (prevents late/stale agent from overwriting human-approved content)
    if (node.humanLocked && !allowUnlockOverride) {
      rejected.push({ nodeId: p.nodeId, code: 'HUMAN_LOCKED', detail: `节点 ${p.nodeId} 已被人工锁定，禁止 Agent 覆盖` });
      continue;
    }

    // Optimistic CAS revision check (mandatory non-empty expectedNodeRev unless patch.force === true)
    const isForced = p.force === true;
    if (!isForced) {
      const expectedRev = typeof p.expectedNodeRev === 'string' ? p.expectedNodeRev.trim() : '';
      if (!expectedRev) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'CAS_MISSING_REV',
          expectedNodeRev: p.expectedNodeRev ?? null,
          currentNodeRev: node.nodeRev,
          detail: `节点 ${p.nodeId} 缺少 expectedNodeRev（需提供非空版本锁，或显式设置 force: true）`
        });
        continue;
      }
      if (expectedRev !== node.nodeRev) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'CAS_CONFLICT',
          expectedNodeRev: expectedRev,
          currentNodeRev: node.nodeRev,
          detail: `节点 ${p.nodeId} 版本已变化（期望 ${expectedRev}，当前 ${node.nodeRev}），请基于最新切片重试`
        });
        continue;
      }
    }

    const isSecNode = isSectionNodeKind(node.kind);
    const patchWarnings = [];

    // Validate newHeading when provided (newlines, explicit ID stability, forbidden/warning phrases)
    let nextHeading = node.heading;
    const hasNewHeading = p.newHeading !== undefined && p.newHeading !== null;
    if (hasNewHeading) {
      const rawHeading = String(p.newHeading);
      if (LINE_BREAK_RE.test(rawHeading)) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'STRUCTURAL_BOUNDARY_VIOLATION',
          field: 'newHeading',
          detail: `节点 ${p.nodeId} 的 newHeading 禁止包含换行符`
        });
        continue;
      }

      const trimmedHeading = rawHeading.trim();
      if (isSecNode && !normalizeForPolicyCheck(trimmedHeading).trim()) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'EMPTY_HEADING',
          field: 'newHeading',
          detail: `节点 ${p.nodeId} 的 newHeading 为空`
        });
        continue;
      }

      if (isSecNode) {
        const oldExplicit = extractExplicitNodeId(node.heading, explicitIdPrefixes);
        const newExplicit = extractExplicitNodeId(trimmedHeading, explicitIdPrefixes);
        if (newExplicit && newExplicit !== node.nodeId) {
          rejected.push({
            nodeId: p.nodeId,
            code: 'STRUCTURAL_BOUNDARY_VIOLATION',
            field: 'newHeading',
            detail: `节点 ${p.nodeId} 的 newHeading 不得声明冲突的显式节点 ID "${newExplicit}"`
          });
          continue;
        }
        if (oldExplicit && newExplicit !== oldExplicit) {
          rejected.push({
            nodeId: p.nodeId,
            code: 'STRUCTURAL_BOUNDARY_VIOLATION',
            field: 'newHeading',
            detail: `节点 ${p.nodeId} 的 newHeading 不得移除原有显式节点 ID "${oldExplicit}"`
          });
          continue;
        }
        nextHeading = trimmedHeading;
      }

      const normHeading = normalizeForPolicyCheck(trimmedHeading);
      const hitHeadingBan = normalizedBans.find((b) => normHeading.includes(b.normalized));
      if (hitHeadingBan) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'DELTA_FORBIDDEN_PHRASE',
          field: 'newHeading',
          phrase: hitHeadingBan.raw,
          detail: `字段 newHeading 命中禁用词「${hitHeadingBan.raw}」`
        });
        continue;
      }

      let headingAmbiguityRejected = false;
      for (const w of normalizedWarnings) {
        if (matchesPolicyPhrase(normHeading, w, warningCaseInsensitive)) {
          const entry = {
            nodeId: p.nodeId,
            code: strictWarnings ? 'POLICY_AMBIGUITY_REJECTED' : 'POLICY_WARNING_AMBIGUITY',
            field: 'newHeading',
            phrase: w.raw,
            detail: `字段 newHeading 命中模糊表达「${w.raw}」，建议替换为明确口径或时间节点`
          };
          if (strictWarnings) {
            rejected.push(entry);
            headingAmbiguityRejected = true;
            break;
          }
          patchWarnings.push(entry);
        }
      }
      if (headingAmbiguityRejected) continue;
    }

    // Validate newContent (supports heading-only section patch when newContent is explicitly omitted)
    const isHeadingOnlySectionPatch = p.newContent === undefined && hasNewHeading && isSecNode;
    let nextText;
    if (isHeadingOnlySectionPatch) {
      nextText = node.content;
    } else {
      const rawNewContent = String(p.newContent ?? '');
      nextText = node.kind === 'title'
        ? rawNewContent.trim()
        : stripBoundaryBlankLines(rawNewContent);

      if (!normalizeForPolicyCheck(nextText).trim()) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'EMPTY_PATCH',
          field: 'newContent',
          detail: `节点 ${p.nodeId} 新内容为空`
        });
        continue;
      }

      const boundaryViolation = findStructuralBoundaryViolation(nextText, node, activeProfile, graph.rawSource);
      if (boundaryViolation) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'STRUCTURAL_BOUNDARY_VIOLATION',
          field: 'newContent',
          ...(boundaryViolation.line ? { line: boundaryViolation.line } : {}),
          detail: boundaryViolation.detail
        });
        continue;
      }

      // Incremental delta redline check on normalized content (blocks ZWSP/invisible/NFKC bypass)
      const normContent = normalizeForPolicyCheck(nextText);
      const hitContentBan = normalizedBans.find((b) => normContent.includes(b.normalized));
      if (hitContentBan) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'DELTA_FORBIDDEN_PHRASE',
          field: 'newContent',
          phrase: hitContentBan.raw,
          detail: `字段 newContent 命中禁用词「${hitContentBan.raw}」`
        });
        continue;
      }

      let contentAmbiguityRejected = false;
      for (const w of normalizedWarnings) {
        if (matchesPolicyPhrase(normContent, w, warningCaseInsensitive)) {
          const entry = {
            nodeId: p.nodeId,
            code: strictWarnings ? 'POLICY_AMBIGUITY_REJECTED' : 'POLICY_WARNING_AMBIGUITY',
            field: 'newContent',
            phrase: w.raw,
            detail: `字段 newContent 命中模糊表达「${w.raw}」，建议替换为明确口径、量化指标或责任人`
          };
          if (strictWarnings) {
            rejected.push(entry);
            contentAmbiguityRejected = true;
            break;
          }
          patchWarnings.push(entry);
        }
      }
      if (contentAmbiguityRejected) continue;

      const rhythmEval = evaluateRhythmConstraints(nextText, node, activeProfile, {
        strictRhythm,
        enforceRhythm
      });
      if (rhythmEval.violation) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'DELTA_RHYTHM_VIOLATION',
          field: rhythmEval.violation.field,
          ...(rhythmEval.violation.line ? { line: rhythmEval.violation.line } : {}),
          detail: rhythmEval.violation.detail
        });
        continue;
      }
      for (const rw of rhythmEval.warnings) patchWarnings.push(rw);
    }

    if (validRefIds) {
      const anchors = extractAnchors(`${nextHeading || ''}\n${nextText}`, anchorOpts);
      const orphan = anchors.all.find((id) => !validRefIds.has(id));
      if (orphan) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'DELTA_ORPHAN_ANCHOR',
          detail: `新内容引用了未登记锚点 [${orphan}]`
        });
        continue;
      }
    }

    for (const pw of patchWarnings) warnings.push(pw);

    prepared.push({
      node,
      nextHeading,
      nextText
    });
  }

  if (rejected.length > 0) {
    const failRes = {
      ok: false,
      docRev: beforeDocRev,
      profileId: graph.profileId,
      applied: [],
      rejected,
      warnings: [],
      markdown
    };
    recordFeedbackIfProvided(feedbackTracker, failRes, patches);
    return failRes;
  }

  // Commit all validated patches cleanly
  const applied = [];
  const expectedAfterRevs = new Map();
  for (const item of prepared) {
    const { node, nextHeading, nextText } = item;
    const beforeRev = node.nodeRev;
    const isSecNode = isSectionNodeKind(node.kind);
    if (isSecNode) node.heading = nextHeading;
    node.content = nextText;
    node.anchors = extractAnchors(`${node.heading || ''}\n${node.content}`, anchorOpts);
    node.nodeRev = revHash(isSecNode ? `${node.heading}\n${node.content}` : node.content);
    applied.push({ nodeId: node.nodeId, beforeRev, afterRev: node.nodeRev });
    expectedAfterRevs.set(node.nodeId, node.nodeRev);
  }

  const nextMarkdown = renderBeatGraph(graph);

  // Post-patch atomic re-parse (pinned to resolved profileId) and invariant verification
  let nextGraph;
  try {
    nextGraph = parseBeatGraph(nextMarkdown, {
      lockedNodeIds,
      profile: graph.profileId,
      anchorPrefixes: graph.anchorPrefixes,
      autoLockApprovedSections,
      lockAcceptanceSections
    });
  } catch (err) {
    const failRes = {
      ok: false,
      docRev: beforeDocRev,
      profileId: graph.profileId,
      applied: [],
      rejected: [{
        nodeId: err?.nodeId || null,
        code: err?.code || 'POST_PATCH_PARSE_ERROR',
        ...(err?.lines ? { lines: err.lines } : {}),
        detail: `补丁后文档重解析失败，已原子回滚：${err.message}`
      }],
      warnings: [],
      markdown
    };
    recordFeedbackIfProvided(feedbackTracker, failRes, patches, { attributeToAttemptedTargets: true });
    return failRes;
  }

  const invariantViolations = verifyPostPatchInvariants(
    beforeSnapshot,
    nextGraph,
    seenTargets,
    expectedAfterRevs,
    allowUnlockOverride
  );

  if (invariantViolations.length > 0) {
    const affectedLockedNodeIds = invariantViolations
      .filter((v) => v.code === 'LOCKED_NODE_INTEGRITY_VIOLATION' && v.nodeId)
      .map((v) => v.nodeId);
    const attemptedNodeIds = [...seenTargets];
    const enrichedViolations = invariantViolations.map((v) => ({
      ...v,
      attemptedNodeIds,
      ...(affectedLockedNodeIds.length > 0 ? { affectedLockedNodeIds } : {})
    }));
    const failRes = {
      ok: false,
      docRev: beforeDocRev,
      profileId: graph.profileId,
      applied: [],
      rejected: enrichedViolations,
      warnings: [],
      markdown
    };
    recordFeedbackIfProvided(feedbackTracker, failRes, patches, { attributeToAttemptedTargets: true });
    return failRes;
  }

  // When automatic profile selection was used, ALWAYS compare detectDocumentProfile(nextMarkdown)
  // against beforeProfileId and re-parse under profile: 'auto' on drift to verify ALL node IDs,
  // kinds, locks, headings, contents, and revisions match — even when no nodes are locked.
  const usedAutoProfile = !profile || profile === 'auto';
  if (usedAutoProfile) {
    const detectedAfter = detectDocumentProfile(nextMarkdown);
    if (detectedAfter.profileId !== graph.profileId) {
      const protectedLockedBefore = beforeSnapshot.filter(
        (b) => b.humanLocked && (!seenTargets.has(b.nodeId) || !allowUnlockOverride)
      );
      const attemptedNodeIds = [...seenTargets];

      let autoNextGraph = null;
      let autoParseErr = null;
      try {
        autoNextGraph = parseBeatGraph(nextMarkdown, {
          lockedNodeIds,
          profile: 'auto',
          anchorPrefixes,
          autoLockApprovedSections,
          lockAcceptanceSections
        });
      } catch (err) {
        autoParseErr = err;
      }

      const driftViolations = [];
      if (autoParseErr) {
        if (protectedLockedBefore.length > 0) {
          const affectedLockedNodeIds = protectedLockedBefore.map((b) => b.nodeId);
          driftViolations.push({
            nodeId: affectedLockedNodeIds[0],
            affectedLockedNodeIds,
            attemptedNodeIds,
            code: 'PROFILE_DRIFT_LOCK_BYPASS',
            beforeProfileId: graph.profileId,
            afterProfileId: detectedAfter.profileId,
            detail: `补丁导致自动识别 Profile 从 "${graph.profileId}" 漂移为 "${detectedAfter.profileId}" 且重解析失败，危及已锁定节点，已原子回滚：${autoParseErr.message}`
          });
        } else {
          driftViolations.push({
            nodeId: null,
            attemptedNodeIds,
            code: 'PROFILE_DRIFT_DETECTED',
            beforeProfileId: graph.profileId,
            afterProfileId: detectedAfter.profileId,
            detail: `补丁导致自动识别 Profile 从 "${graph.profileId}" 漂移为 "${detectedAfter.profileId}" 且自动重解析失败，已原子回滚：${autoParseErr.message}`
          });
        }
      } else {
        const invalidatedLocked = [];
        for (const before of protectedLockedBefore) {
          const afterNode = autoNextGraph.nodeMap[before.nodeId];
          const autoLockLost = before.autoLocked && (!afterNode || !afterNode.autoLocked);
          const lockInvalidated =
            !afterNode ||
            !afterNode.humanLocked ||
            autoLockLost ||
            afterNode.kind !== before.kind ||
            afterNode.nodeRev !== before.nodeRev ||
            afterNode.heading !== before.heading ||
            afterNode.content !== before.content;
          if (lockInvalidated) {
            invalidatedLocked.push({ before, afterNode });
          }
        }

        if (invalidatedLocked.length > 0) {
          const affectedLockedNodeIds = invalidatedLocked.map((item) => item.before.nodeId);
          for (const { before, afterNode } of invalidatedLocked) {
            driftViolations.push({
              nodeId: before.nodeId,
              affectedLockedNodeIds,
              attemptedNodeIds,
              code: 'PROFILE_DRIFT_LOCK_BYPASS',
              beforeProfileId: graph.profileId,
              afterProfileId: detectedAfter.profileId,
              expectedNodeRev: before.nodeRev,
              currentNodeRev: afterNode ? afterNode.nodeRev : null,
              detail: `补丁导致自动识别 Profile 从 "${graph.profileId}" 漂移为 "${detectedAfter.profileId}"，使已锁定节点 ${before.nodeId} 失锁或身份失效，已原子回滚`
            });
          }
        } else {
          const structuralMismatches = [];
          let firstDriftedNodeId = null;

          if (autoNextGraph.nodes.length !== nextGraph.nodes.length) {
            structuralMismatches.push(
              `节点数量变化（${nextGraph.nodes.length} -> ${autoNextGraph.nodes.length}）`
            );
          }

          const checkLen = Math.min(nextGraph.nodes.length, autoNextGraph.nodes.length);
          for (let i = 0; i < checkLen; i++) {
            const expectedNode = nextGraph.nodes[i];
            const autoNode = autoNextGraph.nodes[i];
            if (
              autoNode.nodeId !== expectedNode.nodeId ||
              autoNode.kind !== expectedNode.kind ||
              autoNode.nodeRev !== expectedNode.nodeRev ||
              Boolean(autoNode.humanLocked) !== Boolean(expectedNode.humanLocked) ||
              Boolean(autoNode.autoLocked) !== Boolean(expectedNode.autoLocked) ||
              autoNode.heading !== expectedNode.heading ||
              autoNode.content !== expectedNode.content
            ) {
              if (!firstDriftedNodeId) firstDriftedNodeId = expectedNode.nodeId;
              structuralMismatches.push(
                `节点 ${expectedNode.nodeId} 发生结构/身份/锁态或修订号偏移（${autoNode.nodeId}/${autoNode.kind}, rev ${expectedNode.nodeRev} -> ${autoNode.nodeRev}）`
              );
              if (structuralMismatches.length >= 5) break;
            }
          }

          if (structuralMismatches.length === 0 && autoNextGraph.docRev !== nextGraph.docRev) {
            structuralMismatches.push(
              `docRev 不一致（${nextGraph.docRev} -> ${autoNextGraph.docRev}）`
            );
          }

          if (structuralMismatches.length > 0) {
            driftViolations.push({
              nodeId: firstDriftedNodeId,
              attemptedNodeIds,
              code: 'PROFILE_DRIFT_DETECTED',
              beforeProfileId: graph.profileId,
              afterProfileId: detectedAfter.profileId,
              beforeDocRev: nextGraph.docRev,
              afterDocRev: autoNextGraph.docRev,
              detail: `补丁导致自动识别 Profile 从 "${graph.profileId}" 漂移为 "${detectedAfter.profileId}" 并改变文档结构/节点身份/修订号（${structuralMismatches.join('；')}），已原子回滚`
            });
          }
        }
      }

      if (driftViolations.length > 0) {
        const failRes = {
          ok: false,
          docRev: beforeDocRev,
          profileId: graph.profileId,
          applied: [],
          rejected: driftViolations,
          warnings: [],
          markdown
        };
        recordFeedbackIfProvided(feedbackTracker, failRes, patches, { attributeToAttemptedTargets: true });
        return failRes;
      }
    }
  }

  const okRes = {
    ok: true,
    beforeDocRev,
    docRev: nextGraph.docRev,
    profileId: graph.profileId,
    applied,
    rejected: [],
    warnings,
    markdown: nextMarkdown
  };
  recordFeedbackIfProvided(feedbackTracker, okRes, patches);
  return okRes;
}

module.exports = { applyBeatPatches, normalizeForPolicyCheck };
