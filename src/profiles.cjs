'use strict';

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const ATX_H1_H4_RE = /^([ ]{0,3}(#{1,4})[ \t]+)(\S(?:.*?\S)?)[ \t]*$/;
const WECHAT_SELF_CHECK_H2_RE = /^[ ]{0,3}##\s*自检/;
const WECHAT_SHARED_H2_RE = /^[ ]{0,3}##\s*(?:候选标题|封面文案)/;
const WECHAT_BODY_H2_RE = /^[ ]{0,3}##\s*正文(?:[ \t]|$)/;
const XHS_SECTION_H2_RE = /^[ ]{0,3}##\s*(?:笔记标题|封面图|互动引导|话题标签|标签)(?:[ \t]|$)/;
const XHS_HASHTAG_LINE_RE = /^[ \t]*(?:#[^\s#\[\]]+(?:[ \t]+#[^\s#\[\]]+)+|#(?!\d+(?:[ \t]*$|[ \t]*\[))[^\s#\[\]]+)(?:[ \t]*\[[A-Z]+-[A-Za-z0-9_-]+\])*[ \t]*$/;
const XHS_HASHTAG_TOKEN_RE = /(?:^|[ \t])#[^\s#\[\]]+/g;
const PRD_HEADER_RE = /(?:^|\b)(?:PRD|RFC|Requirements?|Functional Requirements?|Non-Functional Requirements?|API\s+(?:Design|Spec(?:ification)?|Contract)|Acceptance\s+Criteria|SLA|Risks?(?:\s*&\s*Mitigations?)?|KPIs?|Milestones?)(?:\b|$)|(?:需求背景|功能需求|非功能需求|接口设计|接口规范|验收标准|性能指标|风险评估|技术方案)/i;
const PRD_EXPLICIT_TITLE_RE = /(?:^|\b)(?:PRD|RFC)(?:\b|$)|(?:产品需求文档|需求规格说明书)/i;
const FEISHU_HEADER_RE = /(?:^|\b)(?:SOP|Meeting\s+(?:Notes?|Minutes?|Memo)|Weekly\s+Report|Action\s+Items?|Decisions?|Runbook|Postmortem)(?:\b|$)|(?:标准操作|操作流程|会议纪要|周报|行动项|决策记录|待办事项|执行清单|发布流程)/i;
const FEISHU_CALLOUT_RE = /^[ ]{0,3}(?:>[ \t]*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]|>[ \t]*(?:💡|⚠️|📌|✅|❗)|:::[ \t]*callout\b)/i;
const CHECKLIST_RE = /^[ ]{0,3}[-*+][ \t]+\[[ xX]\][ \t]+/;

const PRD_ACCEPTANCE_SLA_RE = /(?:acceptance(?:\s+criteria)?|\bSLA\b|service\s+level|验收标准|验收条件|服务等级)/i;
const PRD_APPROVED_MARKER_RE = /(?:\bapproved\b|\blocked\b|\bfrozen\b|\bsigned[- ]?off\b|已批准|已冻结|已锁(?:定)?|已确认|\[APPROVED\]|\[LOCKED\])/i;

function matchFenceOpen(lineText) {
  const m = FENCE_OPEN_RE.exec(lineText);
  if (!m) return null;
  const marker = m[1];
  const char = marker[0];
  const info = m[2];
  if (char === '`' && info.includes('`')) return null;
  return { char, len: marker.length };
}

function isFenceClose(lineText, fence) {
  if (!fence) return false;
  const m = FENCE_CLOSE_RE.exec(lineText);
  if (!m) return false;
  return m[1][0] === fence.char && m[1].length >= fence.len;
}

function stripInlineCodeLine(s) {
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < n && (s[i + 1] === '`' || s[i + 1] === '\\')) {
      out += ch + s[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let j = i;
      while (j < n && s[j] === '`') j++;
      const tickLen = j - i;
      let k = j;
      let closeEnd = -1;
      while (k < n) {
        if (s[k] === '`') {
          let m = k;
          while (m < n && s[m] === '`') m++;
          if (m - k === tickLen) {
            closeEnd = m;
            break;
          }
          k = m;
        } else {
          k++;
        }
      }
      if (closeEnd !== -1) {
        out += ' ';
        i = closeEnd;
      } else {
        out += s.slice(i, j);
        i = j;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function normalizeProfileDefinition(def) {
  if (!def || typeof def !== 'object') {
    throw new Error('Document profile definition must be an object');
  }
  const id = String(def.id || '').trim();
  if (!id || id === 'auto') {
    throw new Error(`Invalid document profile id "${def.id}" (must be non-empty and not "auto")`);
  }
  const anchorPrefixes = Array.isArray(def.anchorPrefixes) && def.anchorPrefixes.length > 0
    ? [...new Set(def.anchorPrefixes.map((p) => String(p).trim()).filter(Boolean))]
    : ['FACT', 'DEMO', 'ASSET', 'GAP'];

  return Object.freeze({
    id,
    name: String(def.name || id),
    description: String(def.description || ''),
    parserMode: def.parserMode || 'sectioned-markdown',
    nodeIdPrefix: String(def.nodeIdPrefix || (def.parserMode === 'wechat-draft' ? 'BEAT' : 'SEC')),
    explicitIdPrefixes: Array.isArray(def.explicitIdPrefixes) && def.explicitIdPrefixes.length > 0
      ? [...def.explicitIdPrefixes]
      : (def.parserMode === 'wechat-draft' ? ['BEAT'] : ['SEC', 'BEAT']),
    headingStrategy: def.headingStrategy || (def.parserMode === 'wechat-draft' ? 'wechat-h3' : 'auto'),
    anchorPrefixes,
    heroAnchorPrefixes: Array.isArray(def.heroAnchorPrefixes) ? [...def.heroAnchorPrefixes] : ['ASSET'],
    heroAnchorIds: Array.isArray(def.heroAnchorIds) ? [...def.heroAnchorIds] : [],
    headerNodeKinds: Array.isArray(def.headerNodeKinds) ? [...def.headerNodeKinds] : ['title', 'cover'],
    bannedPhrases: Array.isArray(def.bannedPhrases) ? [...def.bannedPhrases] : [],
    warningPhrases: Array.isArray(def.warningPhrases) ? [...def.warningPhrases] : [],
    warningCaseInsensitive: Boolean(def.warningCaseInsensitive),
    rhythm: def.rhythm ? Object.freeze({ ...def.rhythm }) : null,
    autoLockApprovedSections: Boolean(def.autoLockApprovedSections),
    lockableSectionPattern: def.lockableSectionPattern || null,
    approvedMarkerPattern: def.approvedMarkerPattern || null,
    calloutBlocks: Boolean(def.calloutBlocks),
    detect: typeof def.detect === 'function' ? def.detect : null
  });
}

const BUILTIN_PROFILES = [
  normalizeProfileDefinition({
    id: 'wechat-draft',
    name: 'WeChat Official Account Draft',
    description: 'Anchored WeChat draft with 候选标题/封面文案/正文/自检 sections, H3 beats, FACT|DEMO|ASSET|GAP anchors, and editorial redlines',
    parserMode: 'wechat-draft',
    nodeIdPrefix: 'BEAT',
    explicitIdPrefixes: ['BEAT'],
    headingStrategy: 'wechat-h3',
    anchorPrefixes: ['FACT', 'DEMO', 'ASSET', 'GAP'],
    heroAnchorPrefixes: ['ASSET'],
    heroAnchorIds: ['FACT-01', 'FACT-02'],
    headerNodeKinds: ['title', 'cover'],
    bannedPhrases: ['颠覆性突破', '全面领先', '行业第一', '只需一句话直出'],
    warningPhrases: []
  }),
  normalizeProfileDefinition({
    id: 'generic-markdown',
    name: 'Generic Markdown Document',
    description: 'Any Chinese or English Markdown (tech blog, README, wiki, whitepaper) with auto-detected H1-H4 section structure and byte-identical splicing',
    parserMode: 'sectioned-markdown',
    nodeIdPrefix: 'SEC',
    explicitIdPrefixes: ['SEC', 'BEAT'],
    headingStrategy: 'auto',
    anchorPrefixes: ['FACT', 'DEMO', 'ASSET', 'GAP', 'REF', 'FIG', 'TBL'],
    heroAnchorPrefixes: ['ASSET', 'FIG'],
    heroAnchorIds: ['FACT-01', 'FACT-02'],
    headerNodeKinds: ['title', 'cover'],
    bannedPhrases: [],
    warningPhrases: []
  }),
  normalizeProfileDefinition({
    id: 'prd-spec',
    name: 'PRD & Engineering RFC Specification',
    description: 'Product requirements & engineering RFCs with REQ|API|RISK|KPI|GAP|FACT anchors, lockable approved Acceptance/SLA sections, and ambiguity guardrails',
    parserMode: 'sectioned-markdown',
    nodeIdPrefix: 'SEC',
    explicitIdPrefixes: ['SEC', 'BEAT'],
    headingStrategy: 'auto',
    anchorPrefixes: ['REQ', 'API', 'RISK', 'KPI', 'GAP', 'FACT'],
    heroAnchorPrefixes: ['REQ', 'KPI'],
    heroAnchorIds: [],
    headerNodeKinds: ['title'],
    bannedPhrases: [],
    warningPhrases: ['待定', 'TBD', '大概', '尽快'],
    warningCaseInsensitive: true,
    autoLockApprovedSections: true,
    lockableSectionPattern: PRD_ACCEPTANCE_SLA_RE,
    approvedMarkerPattern: PRD_APPROVED_MARKER_RE
  }),
  normalizeProfileDefinition({
    id: 'xiaohongshu-post',
    name: 'Xiaohongshu Short Social Note',
    description: 'Short social notes with HOOK|IMG|TAG|FACT|GAP anchors, title/body/tags/sections detection, mobile rhythm guardrails, and ad-law phrase bans',
    parserMode: 'xiaohongshu-post',
    nodeIdPrefix: 'SEC',
    explicitIdPrefixes: ['SEC', 'BEAT'],
    headingStrategy: 'xhs',
    anchorPrefixes: ['HOOK', 'IMG', 'TAG', 'FACT', 'GAP'],
    heroAnchorPrefixes: ['IMG', 'HOOK'],
    heroAnchorIds: [],
    headerNodeKinds: ['title', 'cover'],
    bannedPhrases: ['全网最低', '100%有效', '第一品牌'],
    warningPhrases: [],
    rhythm: {
      maxTitleChars: 24,
      warnParagraphChars: 160,
      hardMaxParagraphChars: 320
    }
  }),
  normalizeProfileDefinition({
    id: 'feishu-doc',
    name: 'Feishu SOP / Meeting Memo / Weekly Report',
    description: 'Internal SOPs, meeting memos, and weekly reports with DEC|OWNER|ACTION|FACT|GAP anchors, H1-H4 section tree, and byte-identical callout/checklist preservation',
    parserMode: 'sectioned-markdown',
    nodeIdPrefix: 'SEC',
    explicitIdPrefixes: ['SEC', 'BEAT'],
    headingStrategy: 'auto',
    anchorPrefixes: ['DEC', 'OWNER', 'ACTION', 'FACT', 'GAP'],
    heroAnchorPrefixes: ['DEC'],
    heroAnchorIds: [],
    headerNodeKinds: ['title'],
    bannedPhrases: [],
    warningPhrases: [],
    calloutBlocks: true
  })
];

class DocumentProfileRegistry {
  constructor(initialProfiles = BUILTIN_PROFILES) {
    this._profiles = new Map();
    for (const p of initialProfiles) {
      this._profiles.set(p.id, normalizeProfileDefinition(p));
    }
  }

  get(profileId) {
    if (profileId && typeof profileId === 'object' && profileId.id) {
      return normalizeProfileDefinition(profileId);
    }
    const key = String(profileId || '').trim();
    const found = this._profiles.get(key);
    if (!found) {
      const available = [...this._profiles.keys()].join(', ');
      const err = new Error(`Unknown document profile "${profileId}". Available profiles: ${available}`);
      err.code = 'UNKNOWN_PROFILE';
      err.profileId = profileId;
      throw err;
    }
    return found;
  }

  has(profileId) {
    return this._profiles.has(String(profileId || '').trim());
  }

  register(profileDef) {
    const normalized = normalizeProfileDefinition(profileDef);
    this._profiles.set(normalized.id, normalized);
    return normalized;
  }

  list() {
    return [...this._profiles.values()];
  }

  toMap() {
    const obj = {};
    for (const [k, v] of this._profiles.entries()) {
      obj[k] = v;
    }
    return obj;
  }

  detect(markdown) {
    return detectDocumentProfile(markdown, { registry: this });
  }
}

const defaultRegistry = new DocumentProfileRegistry();

const DOCUMENT_PROFILES = new Proxy({}, {
  get(_target, prop) {
    if (typeof prop !== 'string') return undefined;
    return defaultRegistry.has(prop) ? defaultRegistry.get(prop) : undefined;
  },
  ownKeys() {
    return defaultRegistry.list().map((p) => p.id);
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (typeof prop === 'string' && defaultRegistry.has(prop)) {
      return { enumerable: true, configurable: true, value: defaultRegistry.get(prop) };
    }
    return undefined;
  },
  has(_target, prop) {
    return typeof prop === 'string' && defaultRegistry.has(prop);
  }
});

/**
 * Scans non-fenced Markdown lines (skipping optional YAML frontmatter) in a single O(L) pass
 * to inspect heading structure and domain signals.
 */
function inspectMarkdownSignals(markdown) {
  const raw = String(markdown ?? '').replace(/\r\n/g, '\n');
  const lines = raw.length ? raw.split('\n') : [];

  let startIdx = 0;
  if (lines.length > 0 && /^\uFEFF?---[ \t]*$/.test(lines[0])) {
    for (let k = 1; k < lines.length; k++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[k])) {
        startIdx = k + 1;
        break;
      }
    }
  }

  const headings = [];
  let wechatSelfCheckH2Count = 0;
  let wechatSharedH2Count = 0;
  let hasWechatBodyH2 = false;
  let inWechatBodySection = false;
  let wechatBodyH3Count = 0;
  let xhsSectionH2Count = 0;
  let xhsHashtagLines = 0;
  let xhsHashtagCount = 0;
  let xhsKeywordHits = 0;
  let prdHeaderHits = 0;
  let prdExplicitTitleHits = 0;
  let prdApprovedHeadingHits = 0;
  let feishuHeaderHits = 0;
  let feishuCalloutHits = 0;
  let checklistHits = 0;

  const anchorCounts = {
    FACT: 0, DEMO: 0, ASSET: 0, GAP: 0,
    REQ: 0, API: 0, RISK: 0, KPI: 0,
    HOOK: 0, IMG: 0, TAG: 0,
    DEC: 0, OWNER: 0, ACTION: 0
  };
  const SIGNAL_ANCHOR_RE = /\[(FACT|DEMO|ASSET|GAP|REQ|API|RISK|KPI|HOOK|IMG|TAG|DEC|OWNER|ACTION)-[A-Za-z0-9_-]+\]/g;

  let fence = null;
  for (let i = startIdx; i < lines.length; i++) {
    const line = i === 0 && lines[i].startsWith('\uFEFF') ? lines[i].slice(1) : lines[i];

    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      continue;
    }

    if (WECHAT_SELF_CHECK_H2_RE.test(line)) {
      wechatSelfCheckH2Count++;
      inWechatBodySection = false;
    } else if (WECHAT_SHARED_H2_RE.test(line)) {
      wechatSharedH2Count++;
      inWechatBodySection = false;
    } else if (WECHAT_BODY_H2_RE.test(line)) {
      hasWechatBodyH2 = true;
      inWechatBodySection = true;
    } else if (/^[ ]{0,3}##(?:[ \t]|$)/.test(line)) {
      inWechatBodySection = false;
    }
    if (XHS_SECTION_H2_RE.test(line)) xhsSectionH2Count++;
    if (XHS_HASHTAG_LINE_RE.test(line)) {
      xhsHashtagLines++;
      const tagMatches = line.match(XHS_HASHTAG_TOKEN_RE);
      xhsHashtagCount += tagMatches ? tagMatches.length : 1;
    }
    if (/(?:小红书|种草|姐妹们|家人们|点赞收藏)/.test(line)) xhsKeywordHits++;
    if (FEISHU_CALLOUT_RE.test(line)) feishuCalloutHits++;
    if (CHECKLIST_RE.test(line)) checklistHits++;

    const hm = ATX_H1_H4_RE.exec(line);
    if (hm) {
      const level = hm[2].length;
      const text = hm[3];
      headings.push({ lineIdx: i, level, text });
      if (inWechatBodySection && level === 3) wechatBodyH3Count++;
      if (PRD_HEADER_RE.test(text)) prdHeaderHits++;
      if (PRD_EXPLICIT_TITLE_RE.test(text)) prdExplicitTitleHits++;
      if (PRD_ACCEPTANCE_SLA_RE.test(text) && PRD_APPROVED_MARKER_RE.test(text)) prdApprovedHeadingHits++;
      if (FEISHU_HEADER_RE.test(text)) feishuHeaderHits++;
    }

    // Strip inline code spans using CommonMark-accurate backtick matching
    const searchable = line.includes('`') ? stripInlineCodeLine(line) : line;
    SIGNAL_ANCHOR_RE.lastIndex = 0;
    let am;
    while ((am = SIGNAL_ANCHOR_RE.exec(searchable)) !== null) {
      anchorCounts[am[1]]++;
    }
  }

  const h1Count = headings.reduce((acc, h) => acc + (h.level === 1 ? 1 : 0), 0);
  const prdStandaloneApprovedH1 = Boolean(
    headings.length > 0 &&
    headings[0].level === 1 &&
    h1Count === 1 &&
    PRD_ACCEPTANCE_SLA_RE.test(headings[0].text) &&
    PRD_APPROVED_MARKER_RE.test(headings[0].text)
  );
  const prdApprovedSectionHits = prdStandaloneApprovedH1
    ? Math.max(0, prdApprovedHeadingHits - 1)
    : prdApprovedHeadingHits;

  return {
    headings,
    wechatSelfCheckH2Count,
    wechatSharedH2Count,
    wechatStrongH2Count: wechatSelfCheckH2Count + wechatSharedH2Count,
    hasWechatBodyH2,
    wechatBodyH3Count,
    xhsSectionH2Count,
    xhsHashtagLines,
    xhsHashtagCount,
    xhsKeywordHits,
    prdHeaderHits,
    prdExplicitTitleHits,
    prdStandaloneApprovedH1,
    prdApprovedSectionHits,
    feishuHeaderHits,
    feishuCalloutHits,
    checklistHits,
    anchorCounts
  };
}

function detectHeadingStructure(headings, { treatSingleH1AsTitle = true } = {}) {
  const list = Array.isArray(headings) ? headings : [];
  if (list.length === 0) {
    return {
      mode: 'flat',
      primaryLevel: null,
      levels: [],
      hasDocTitle: false,
      counts: { 1: 0, 2: 0, 3: 0, 4: 0 }
    };
  }

  const counts = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const h of list) {
    if (counts[h.level] !== undefined) counts[h.level]++;
  }

  const hasDocTitle = Boolean(
    treatSingleH1AsTitle &&
    list[0].level === 1 &&
    counts[1] === 1
  );

  const sectionHeadings = hasDocTitle ? list.slice(1) : list;
  const levelSet = new Set();
  for (const h of sectionHeadings) levelSet.add(h.level);
  const levels = [...levelSet].sort((a, b) => a - b);

  if (levels.length === 0) {
    return {
      mode: 'flat',
      primaryLevel: null,
      levels: [],
      hasDocTitle,
      counts
    };
  }
  if (levels.length === 1) {
    return {
      mode: `h${levels[0]}`,
      primaryLevel: levels[0],
      levels,
      hasDocTitle,
      counts
    };
  }
  return {
    mode: 'mixed-tree',
    primaryLevel: levels[0],
    levels,
    hasDocTitle,
    counts
  };
}

/**
 * Deterministically inspects Markdown text and selects the best matching DocumentProfile.
 */
function detectDocumentProfile(markdown, { registry = defaultRegistry } = {}) {
  const raw = String(markdown ?? '');
  const sig = inspectMarkdownSignals(raw);
  const headingStructure = detectHeadingStructure(sig.headings);

  const scores = {
    'wechat-draft': 0,
    'prd-spec': 0,
    'xiaohongshu-post': 0,
    'feishu-doc': 0,
    'generic-markdown': 0
  };
  const reasons = {
    'wechat-draft': [],
    'prd-spec': [],
    'xiaohongshu-post': [],
    'feishu-doc': [],
    'generic-markdown': ['default structural Markdown fallback']
  };

  // WeChat draft scoring (shared headings like 候选标题/封面文案 are weighted evidence, not unconditional overrides)
  if (sig.wechatSelfCheckH2Count > 0) {
    scores['wechat-draft'] += 8 + sig.wechatSelfCheckH2Count * 3;
    reasons['wechat-draft'].push(`matched ${sig.wechatSelfCheckH2Count} WeChat self-check header(s) (自检)`);
  }
  if (sig.wechatSharedH2Count > 0) {
    scores['wechat-draft'] += 4 + Math.min(4, sig.wechatSharedH2Count * 2);
    reasons['wechat-draft'].push(`matched ${sig.wechatSharedH2Count} shared editorial header(s) (候选标题/封面文案)`);
  }
  if (sig.hasWechatBodyH2) {
    if (sig.wechatBodyH3Count > 0) {
      scores['wechat-draft'] += 6 + Math.min(4, sig.wechatBodyH3Count);
      reasons['wechat-draft'].push(`matched WeChat "## 正文" with ${sig.wechatBodyH3Count} H3 beat(s)`);
    } else {
      scores['wechat-draft'] += sig.wechatSharedH2Count > 0 ? 2 : 6;
      reasons['wechat-draft'].push('matched "## 正文" section');
    }
  }
  const wechatDomainAnchors = sig.anchorCounts.DEMO + sig.anchorCounts.ASSET;
  if (wechatDomainAnchors > 0 && (sig.hasWechatBodyH2 || sig.wechatStrongH2Count > 0)) {
    scores['wechat-draft'] += Math.min(4, wechatDomainAnchors * 2);
  }

  // PRD spec scoring
  const prdAnchors = sig.anchorCounts.REQ + sig.anchorCounts.API + sig.anchorCounts.RISK + sig.anchorCounts.KPI;
  if (prdAnchors > 0) {
    scores['prd-spec'] += 6 + prdAnchors * 3;
    reasons['prd-spec'].push(`matched ${prdAnchors} PRD anchor(s) (REQ/API/RISK/KPI)`);
  }
  if (sig.prdHeaderHits > 0) {
    scores['prd-spec'] += sig.prdHeaderHits * 3;
    reasons['prd-spec'].push(`matched ${sig.prdHeaderHits} PRD/RFC section heading(s)`);
  }
  if (sig.prdExplicitTitleHits > 0) {
    scores['prd-spec'] += Math.min(6, sig.prdExplicitTitleHits * 3);
    reasons['prd-spec'].push(`matched ${sig.prdExplicitTitleHits} explicit PRD/RFC title heading(s)`);
  }
  if (sig.prdStandaloneApprovedH1) {
    scores['prd-spec'] = Math.max(scores['prd-spec'] + 4, 7);
    reasons['prd-spec'].push('matched standalone approved Acceptance/SLA H1 heading');
  }
  if (sig.prdApprovedSectionHits > 0) {
    scores['prd-spec'] += Math.min(4, sig.prdApprovedSectionHits * 2);
    reasons['prd-spec'].push(`matched ${sig.prdApprovedSectionHits} approved Acceptance/SLA section heading(s)`);
  }

  // Xiaohongshu post scoring
  const xhsAnchors = sig.anchorCounts.HOOK + sig.anchorCounts.IMG + sig.anchorCounts.TAG;
  if (xhsAnchors > 0) {
    scores['xiaohongshu-post'] += 8 + xhsAnchors * 3;
    reasons['xiaohongshu-post'].push(`matched ${xhsAnchors} Xiaohongshu anchor(s) (HOOK/IMG/TAG)`);
  }
  if (sig.xhsSectionH2Count > 0) {
    scores['xiaohongshu-post'] += 4 + sig.xhsSectionH2Count * 4;
    reasons['xiaohongshu-post'].push(`matched ${sig.xhsSectionH2Count} Xiaohongshu section header(s)`);
  }
  const hasStrongHashtagEvidence = sig.xhsHashtagLines > 0 && (
    sig.xhsHashtagCount >= 2 ||
    xhsAnchors > 0 ||
    sig.xhsSectionH2Count > 0
  );
  if (sig.xhsHashtagLines > 0) {
    if (hasStrongHashtagEvidence) {
      scores['xiaohongshu-post'] += 6 + sig.xhsHashtagLines * 2;
      reasons['xiaohongshu-post'].push(`matched ${sig.xhsHashtagLines} hashtag line(s) (${sig.xhsHashtagCount} tag(s))`);
    } else {
      // A lone single hashtag (e.g. trailing "#release") without XHS anchors, multiple tags, or XHS structure is only weak evidence
      scores['xiaohongshu-post'] += 2;
      reasons['xiaohongshu-post'].push('matched 1 lone hashtag line (weak signal)');
    }
  }
  if (sig.xhsKeywordHits > 0) {
    scores['xiaohongshu-post'] += Math.min(4, sig.xhsKeywordHits * 2);
    reasons['xiaohongshu-post'].push('matched Xiaohongshu style markers');
  }
  const hasStrongXhsSignal = xhsAnchors > 0 || sig.xhsSectionH2Count > 0 || hasStrongHashtagEvidence;
  if (hasStrongXhsSignal && sig.wechatSharedH2Count > 0) {
    scores['xiaohongshu-post'] += Math.min(4, sig.wechatSharedH2Count * 2);
  }

  // Feishu doc scoring
  const feishuAnchors = sig.anchorCounts.DEC + sig.anchorCounts.OWNER + sig.anchorCounts.ACTION;
  if (feishuAnchors > 0) {
    scores['feishu-doc'] += 6 + feishuAnchors * 3;
    reasons['feishu-doc'].push(`matched ${feishuAnchors} Feishu anchor(s) (DEC/OWNER/ACTION)`);
  }
  if (sig.feishuHeaderHits > 0) {
    scores['feishu-doc'] += sig.feishuHeaderHits * 3;
    reasons['feishu-doc'].push(`matched ${sig.feishuHeaderHits} SOP/memo/report heading(s)`);
  }
  if (sig.feishuCalloutHits > 0) {
    scores['feishu-doc'] += 3 + Math.min(4, sig.feishuCalloutHits);
    reasons['feishu-doc'].push(`matched ${sig.feishuCalloutHits} Feishu callout block(s)`);
  }
  if (sig.checklistHits > 0 && (feishuAnchors > 0 || sig.feishuHeaderHits > 0 || sig.feishuCalloutHits > 0)) {
    scores['feishu-doc'] += Math.min(4, sig.checklistHits * 2);
    reasons['feishu-doc'].push(`matched ${sig.checklistHits} checklist item(s)`);
  }

  // Custom registered profiles with optional detect(markdown, signals) scorer
  let hasCustomProfileSignal = false;
  for (const prof of registry.list()) {
    if (prof.detect && !Object.prototype.hasOwnProperty.call(scores, prof.id)) {
      const customScore = Number(prof.detect(raw, sig)) || 0;
      if (customScore > 0) {
        hasCustomProfileSignal = true;
        scores[prof.id] = customScore;
        reasons[prof.id] = [`custom detector score=${customScore}`];
      }
    }
  }

  // Reserve unambiguous WeChat auto-selection for documents lacking competing XHS/PRD/Feishu/custom signals
  let selectedId = 'generic-markdown';
  let confidence = 'fallback';

  const hasCompetingSignal =
    scores['xiaohongshu-post'] > 0 ||
    scores['prd-spec'] > 0 ||
    scores['feishu-doc'] > 0 ||
    hasCustomProfileSignal;
  const isUnambiguousWechat = !hasCompetingSignal && (
    sig.wechatSelfCheckH2Count > 0 ||
    (sig.hasWechatBodyH2 && sig.wechatBodyH3Count > 0) ||
    (sig.wechatSharedH2Count > 0 && sig.hasWechatBodyH2)
  );

  if (isUnambiguousWechat) {
    selectedId = 'wechat-draft';
    confidence = 'high';
  } else {
    // Deterministic priority tie-breaking order: wechat-draft > prd-spec > xiaohongshu-post > feishu-doc > custom
    const candidates = Object.keys(scores).filter((k) => k !== 'generic-markdown');
    let bestId = null;
    let bestScore = 0;
    for (const cid of candidates) {
      if (scores[cid] > bestScore) {
        bestScore = scores[cid];
        bestId = cid;
      }
    }
    if (bestId && bestScore >= 6) {
      selectedId = bestId;
      confidence = bestScore >= 10 ? 'high' : 'medium';
    }
  }

  const profile = registry.get(selectedId);
  const resolvedHeadingStructure = selectedId === 'wechat-draft'
    ? { mode: 'wechat-h3', primaryLevel: 3, levels: [3], hasDocTitle: false, counts: headingStructure.counts }
    : headingStructure;

  return {
    id: profile.id,
    profileId: profile.id,
    profile,
    confidence,
    reasons: reasons[selectedId] || [],
    scores,
    headingStructure: resolvedHeadingStructure
  };
}

function resolveDocumentProfile(markdown, profileOpt = 'auto', { registry = defaultRegistry } = {}) {
  if (!profileOpt || profileOpt === 'auto') {
    return detectDocumentProfile(markdown, { registry });
  }
  const profile = registry.get(profileOpt);
  const sig = inspectMarkdownSignals(markdown);
  const headingStructure = profile.parserMode === 'wechat-draft'
    ? { mode: 'wechat-h3', primaryLevel: 3, levels: [3], hasDocTitle: false, counts: detectHeadingStructure(sig.headings).counts }
    : detectHeadingStructure(sig.headings);

  return {
    id: profile.id,
    profileId: profile.id,
    profile,
    confidence: 'explicit',
    reasons: [`explicitly selected profile "${profile.id}"`],
    scores: {},
    headingStructure
  };
}

function getDocumentProfile(profileId) {
  return defaultRegistry.get(profileId);
}

function registerDocumentProfile(profileDef) {
  return defaultRegistry.register(profileDef);
}

function listDocumentProfiles() {
  return defaultRegistry.list();
}

function shouldAutoLockSection(profile, heading, { autoLockApprovedSections = true, lockAcceptanceSections = false } = {}) {
  if (!profile || !heading) return false;
  if (!profile.lockableSectionPattern) return false;
  if (!profile.lockableSectionPattern.test(heading)) return false;
  if (lockAcceptanceSections) return true;
  if (autoLockApprovedSections && profile.autoLockApprovedSections && profile.approvedMarkerPattern) {
    return profile.approvedMarkerPattern.test(heading);
  }
  return false;
}

module.exports = {
  DOCUMENT_PROFILES,
  DocumentProfileRegistry,
  getDocumentProfile,
  registerDocumentProfile,
  listDocumentProfiles,
  detectDocumentProfile,
  resolveDocumentProfile,
  detectHeadingStructure,
  shouldAutoLockSection,
  PRD_ACCEPTANCE_SLA_RE,
  PRD_APPROVED_MARKER_RE
};
