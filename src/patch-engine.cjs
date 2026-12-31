'use strict';
const {
  parseBeatGraph,
  renderBeatGraph,
  extractAnchors,
  revHash,
  matchFenceOpen,
  isFenceClose,
  extractExplicitBeatId
} = require('./beat-graph.cjs');

const INVISIBLE_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\u00AD\uFEFF]/g;
const LINE_BREAK_RE = /[\r\n\u2028\u2029]/;
const STRUCTURAL_HEADING_RE = /^[ ]{0,3}(?:#{2,3}(?:[ \t]|$)|##\s*(?:候选标题|封面文案|正文|自检))/;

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

/**
 * Checks patch content for structural boundary violations:
 * - Unfenced/unescaped H2/H3 structural headings at line start
 * - Unclosed fenced code blocks that would swallow subsequent headings
 * - YAML frontmatter delimiter at byte 0 of the document
 */
function findStructuralBoundaryViolation(content, node) {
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
  if (node.nodeStart === 0 && lines.length > 0 && /^\uFEFF?---[ \t]*$/.test(lines[0])) {
    return {
      reason: 'FRONTMATTER_INJECTION',
      line: 1,
      detail: `节点 ${node.nodeId} 位于文首，禁止以 YAML frontmatter 分隔线 "---" 开头`
    };
  }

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
    if (STRUCTURAL_HEADING_RE.test(line)) {
      return {
        reason: 'STRUCTURAL_HEADING_INJECTION',
        line: i + 1,
        detail: `节点 ${node.nodeId} 新内容第 ${i + 1} 行包含未转义/未围栏的结构级标题（H2/H3），禁止通过正文注入新节点边界`
      };
    }
  }

  if (fence) {
    return {
      reason: 'UNCLOSED_CODE_FENCE',
      detail: `节点 ${node.nodeId} 新内容包含未闭合的代码围栏（${fence.char.repeat(fence.len)}），可能破坏后续节点边界`
    };
  }

  return null;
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

/**
 * Atomic CAS Optimistic-Concurrency Beat Patcher with Human-Lock Guard (A2AB-06),
 * structural boundary protection, normalized policy audit, and post-patch invariant rollback.
 */
function applyBeatPatches(markdown, patches = [], {
  lockedNodeIds = [],
  bannedPhrases = ['颠覆性突破', '全面领先', '行业第一', '只需一句话直出'],
  validRefIds = null,
  allowUnlockOverride = false
} = {}) {
  let graph;
  try {
    graph = parseBeatGraph(markdown, { lockedNodeIds });
  } catch (err) {
    if (err && err.code === 'DUPLICATE_EXPLICIT_ID') {
      return {
        ok: false,
        docRev: null,
        applied: [],
        rejected: [{
          nodeId: err.nodeId || null,
          code: 'DUPLICATE_EXPLICIT_ID',
          lines: err.lines || [],
          detail: err.message
        }],
        markdown
      };
    }
    throw err;
  }

  const beforeDocRev = graph.docRev;
  const beforeSnapshot = graph.nodes.map((n) => ({
    nodeId: n.nodeId,
    kind: n.kind,
    heading: n.heading,
    content: n.content,
    nodeRev: n.nodeRev,
    humanLocked: n.humanLocked
  }));

  if (!patches || patches.length === 0) {
    return {
      ok: true,
      beforeDocRev,
      docRev: beforeDocRev,
      applied: [],
      rejected: [],
      markdown: renderBeatGraph(graph)
    };
  }

  const normalizedBans = (bannedPhrases || [])
    .map((phrase) => ({ raw: phrase, normalized: normalizeForPolicyCheck(phrase) }))
    .filter((entry) => entry.normalized.length > 0);

  const rejected = [];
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

    // A2AB-06: Human lock protection (prevents late/stale agent from overwriting human-approved title/paragraph)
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

    // Validate newHeading when provided (newlines, explicit ID stability, and forbidden phrases)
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
      if (node.kind === 'beat' && !normalizeForPolicyCheck(trimmedHeading).trim()) {
        rejected.push({
          nodeId: p.nodeId,
          code: 'EMPTY_HEADING',
          field: 'newHeading',
          detail: `节点 ${p.nodeId} 的 newHeading 为空`
        });
        continue;
      }

      if (node.kind === 'beat') {
        const oldExplicit = extractExplicitBeatId(node.heading);
        const newExplicit = extractExplicitBeatId(trimmedHeading);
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
    }

    // Validate newContent (supports heading-only beat patch when newContent is explicitly omitted)
    const isHeadingOnlyBeatPatch = p.newContent === undefined && hasNewHeading && node.kind === 'beat';
    let nextText;
    if (isHeadingOnlyBeatPatch) {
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

      const boundaryViolation = findStructuralBoundaryViolation(nextText, node);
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
    }

    if (validRefIds) {
      const anchors = extractAnchors(`${nextHeading || ''}\n${nextText}`);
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

    prepared.push({
      node,
      nextHeading,
      nextText
    });
  }

  if (rejected.length > 0) {
    return {
      ok: false,
      docRev: beforeDocRev,
      applied: [],
      rejected,
      markdown
    };
  }

  // Commit all validated patches cleanly
  const applied = [];
  const expectedAfterRevs = new Map();
  for (const item of prepared) {
    const { node, nextHeading, nextText } = item;
    const beforeRev = node.nodeRev;
    if (node.kind === 'beat') node.heading = nextHeading;
    node.content = nextText;
    node.anchors = extractAnchors(`${node.heading || ''}\n${node.content}`);
    node.nodeRev = revHash(node.kind === 'beat' ? `${node.heading}\n${node.content}` : node.content);
    applied.push({ nodeId: node.nodeId, beforeRev, afterRev: node.nodeRev });
    expectedAfterRevs.set(node.nodeId, node.nodeRev);
  }

  const nextMarkdown = renderBeatGraph(graph);

  // Post-patch atomic re-parse and invariant verification (rollback on ANY violation)
  let nextGraph;
  try {
    nextGraph = parseBeatGraph(nextMarkdown, { lockedNodeIds });
  } catch (err) {
    return {
      ok: false,
      docRev: beforeDocRev,
      applied: [],
      rejected: [{
        nodeId: err?.nodeId || null,
        code: err?.code || 'POST_PATCH_PARSE_ERROR',
        ...(err?.lines ? { lines: err.lines } : {}),
        detail: `补丁后文档重解析失败，已原子回滚：${err.message}`
      }],
      markdown
    };
  }

  const invariantViolations = verifyPostPatchInvariants(
    beforeSnapshot,
    nextGraph,
    seenTargets,
    expectedAfterRevs,
    allowUnlockOverride
  );

  if (invariantViolations.length > 0) {
    return {
      ok: false,
      docRev: beforeDocRev,
      applied: [],
      rejected: invariantViolations,
      markdown
    };
  }

  return {
    ok: true,
    beforeDocRev,
    docRev: nextGraph.docRev,
    applied,
    rejected: [],
    markdown: nextMarkdown
  };
}

module.exports = { applyBeatPatches, normalizeForPolicyCheck };
