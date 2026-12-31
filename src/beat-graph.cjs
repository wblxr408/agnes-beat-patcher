'use strict';
const { createHash } = require('node:crypto');
const {
  getDocumentProfile,
  resolveDocumentProfile,
  detectHeadingStructure,
  shouldAutoLockSection
} = require('./profiles.cjs');

const DEFAULT_ANCHOR_PREFIXES = ['FACT', 'DEMO', 'ASSET', 'GAP'];
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const CALLOUT_OPEN_RE = /^[ ]{0,3}:::[ \t]*[A-Za-z0-9_-]+.*$/;
const CALLOUT_CLOSE_RE = /^[ ]{0,3}:::[ \t]*$/;
const TITLE_ITEM_RE = /^([ \t]*(?:\d+(?:[.、][ \t]*|[ \t]+)|[-*+][ \t]+))(\S(?:.*?\S)?)[ \t]*$/;
const H3_HEADING_RE = /^([ ]{0,3}###[ \t]+)(\S(?:.*?\S)?)[ \t]*$/;
const ATX_H1_H4_RE = /^([ ]{0,3}(#{1,4})[ \t]+)(\S(?:.*?\S)?)[ \t]*$/;
const XHS_HASHTAG_ONLY_LINE_RE = /^[ \t]*(?:#[^\s#\[\]]+(?:[ \t]+#[^\s#\[\]]+)*)(?:[ \t]*\[[A-Z]+-[A-Za-z0-9_-]+\])*[ \t]*$/;

const anchorRegexCache = new Map();
const explicitIdRegexCache = new Map();

const revHash = (s) => createHash('sha256').update(String(s || '').replace(/\r\n/g, '\n').trim(), 'utf8').digest('hex').slice(0, 16);

function isSectionNodeKind(kind) {
  return kind === 'beat' || kind === 'section';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getAnchorRegex(prefixes) {
  const list = Array.isArray(prefixes) && prefixes.length > 0 ? prefixes : DEFAULT_ANCHOR_PREFIXES;
  const key = list.join('|');
  let re = anchorRegexCache.get(key);
  if (!re) {
    const escaped = list.map(escapeRegExp).join('|');
    re = new RegExp(`\\[(${escaped})-([A-Za-z0-9_-]+)\\]`, 'g');
    anchorRegexCache.set(key, re);
  }
  return re;
}

function getExplicitIdRegex(prefixes) {
  const list = Array.isArray(prefixes) && prefixes.length > 0 ? prefixes : ['BEAT'];
  const key = list.join('|');
  let re = explicitIdRegexCache.get(key);
  if (!re) {
    const escaped = list.map(escapeRegExp).join('|');
    re = new RegExp(`\\b((?:${escaped})-\\d+)\\b`);
    explicitIdRegexCache.set(key, re);
  }
  return re;
}

function matchFenceOpen(lineText) {
  const m = FENCE_OPEN_RE.exec(lineText);
  if (!m) return null;
  const marker = m[1];
  const char = marker[0];
  const info = m[2];
  // CommonMark §4.5: backtick code fence info strings cannot contain backtick characters
  if (char === '`' && info.includes('`')) return null;
  return { char, len: marker.length };
}

function isFenceClose(lineText, fence) {
  if (!fence) return false;
  const m = FENCE_CLOSE_RE.exec(lineText);
  if (!m) return false;
  return m[1][0] === fence.char && m[1].length >= fence.len;
}

/**
 * Strips CommonMark inline code spans (`...`, ``...``, etc.) from a non-fenced text segment,
 * replacing each matched code span with a space so adjacent tokens cannot accidentally merge.
 */
function stripInlineCode(text) {
  const s = String(text ?? '');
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

/**
 * Removes fenced code blocks (``` / ~~~) and inline code spans while keeping non-code text intact.
 * Paragraph-scopes inline code spans across blank lines per CommonMark.
 */
function stripMarkdownCode(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const segments = [];
  let paragraph = [];
  let fence = null;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    segments.push(stripInlineCode(paragraph.join('\n')));
    paragraph = [];
  };

  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      flushParagraph();
      fence = opened;
      continue;
    }
    if (!/\S/.test(line)) {
      flushParagraph();
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  return segments.join('\n');
}

function extractExplicitNodeId(heading, prefixes = ['BEAT']) {
  const cleaned = stripInlineCode(String(heading ?? ''));
  const re = getExplicitIdRegex(prefixes);
  const m = re.exec(cleaned);
  return m ? m[1] : null;
}

function extractExplicitBeatId(heading) {
  return extractExplicitNodeId(heading, ['BEAT']);
}

/**
 * Extracts semantic reference anchors from non-code Markdown text.
 * Supports custom `anchorPrefixes` (or `profile`) while keeping `{ facts, demos, assets, gaps, byPrefix, all }`
 * 100% backward-compatible.
 */
function extractAnchors(text, options = {}) {
  let prefixes = DEFAULT_ANCHOR_PREFIXES;
  if (Array.isArray(options)) {
    prefixes = options.length > 0 ? options : DEFAULT_ANCHOR_PREFIXES;
  } else if (options && typeof options === 'object') {
    if (Array.isArray(options.anchorPrefixes) && options.anchorPrefixes.length > 0) {
      prefixes = options.anchorPrefixes;
    } else if (options.profile) {
      const prof = typeof options.profile === 'string' ? getDocumentProfile(options.profile) : options.profile;
      if (prof && Array.isArray(prof.anchorPrefixes) && prof.anchorPrefixes.length > 0) {
        prefixes = prof.anchorPrefixes;
      }
    }
  }

  const byPrefix = {};
  for (const p of prefixes) byPrefix[p] = [];
  const out = { facts: [], demos: [], assets: [], gaps: [], byPrefix, all: [] };
  const seen = new Set();
  const searchable = stripMarkdownCode(text);
  const re = getAnchorRegex(prefixes);
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(searchable)) !== null) {
    const prefix = m[1];
    const id = `${prefix}-${m[2]}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.all.push(id);
    if (!byPrefix[prefix]) byPrefix[prefix] = [];
    byPrefix[prefix].push(id);
    if (prefix === 'FACT') out.facts.push(id);
    if (prefix === 'DEMO') out.demos.push(id);
    if (prefix === 'ASSET') out.assets.push(id);
    if (prefix === 'GAP') out.gaps.push(id);
  }
  re.lastIndex = 0;
  return out;
}

function scanLines(rawSource) {
  const lines = [];
  const len = rawSource.length;
  if (len === 0) return lines;

  let pos = 0;
  let lineNumber = 1;
  while (pos < len) {
    const lf = rawSource.indexOf('\n', pos);
    if (lf === -1) {
      lines.push({
        lineNumber,
        start: pos,
        end: len,
        eol: '',
        fullEnd: len,
        text: rawSource.slice(pos, len)
      });
      break;
    }
    const isCrlf = lf > pos && rawSource[lf - 1] === '\r';
    const end = isCrlf ? lf - 1 : lf;
    const eol = isCrlf ? '\r\n' : '\n';
    lines.push({
      lineNumber,
      start: pos,
      end,
      eol,
      fullEnd: lf + 1,
      text: rawSource.slice(pos, end)
    });
    pos = lf + 1;
    lineNumber++;
  }
  return lines;
}

function createDuplicateIdError(nodeId, firstLine, dupLine) {
  const err = new Error(`Duplicate explicit node ID "${nodeId}" at line ${dupLine} (first defined at line ${firstLine})`);
  err.code = 'DUPLICATE_EXPLICIT_ID';
  err.nodeId = nodeId;
  err.firstLine = firstLine;
  err.line = dupLine;
  err.lines = [firstLine, dupLine];
  return err;
}

function attachOrigMeta(node, meta) {
  Object.defineProperty(node, '_orig', {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: false
  });
  return node;
}

function hasClosingCalloutAhead(lines, fromIdx) {
  let fence = null;
  for (let k = fromIdx + 1; k < lines.length; k++) {
    const t = lines[k].text;
    if (fence) {
      if (isFenceClose(t, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(t);
    if (opened) {
      fence = opened;
      continue;
    }
    if (CALLOUT_CLOSE_RE.test(t)) return true;
  }
  return false;
}

function trimNonEmptyRange(lineArr) {
  let firstIdx = -1;
  let lastIdx = -1;
  for (let idx = 0; idx < lineArr.length; idx++) {
    if (/\S/.test(lineArr[idx].text)) {
      if (firstIdx === -1) firstIdx = idx;
      lastIdx = idx;
    }
  }
  return { firstIdx, lastIdx };
}

/**
 * WeChat draft parser — preserves 100% of original WeChat behavior.
 */
function parseWechatRawItems(lines, startLineIdx) {
  let hasExplicitBodySection = false;
  {
    let fence = null;
    for (let i = startLineIdx; i < lines.length; i++) {
      const text = i === 0 && lines[i].text.startsWith('\uFEFF') ? lines[i].text.slice(1) : lines[i].text;
      if (fence) {
        if (isFenceClose(text, fence)) fence = null;
        continue;
      }
      const opened = matchFenceOpen(text);
      if (opened) {
        fence = opened;
        continue;
      }
      if (/^[ ]{0,3}##\s*正文/.test(text)) {
        hasExplicitBodySection = true;
        break;
      }
    }
  }

  const rawItems = [];
  const explicitLines = new Map();
  let coverEmittedLine = null;
  let selfCheckEmittedLine = null;
  let mode = hasExplicitBodySection ? 'preamble' : 'body';
  let curBeat = null;
  let curCover = null;
  let curSelf = null;
  let titleNum = 0;
  let fence = null;

  const flushCurrent = () => {
    if (curBeat) {
      rawItems.push(curBeat);
      curBeat = null;
    }
    if (curCover) {
      if (curCover.lines.some((l) => /\S/.test(l.text))) {
        if (coverEmittedLine !== null) {
          throw createDuplicateIdError('COVER', coverEmittedLine, curCover.sectionLineNumber);
        }
        coverEmittedLine = curCover.sectionLineNumber;
        rawItems.push(curCover);
      }
      curCover = null;
    }
    if (curSelf) {
      if (curSelf.lines.some((l) => /\S/.test(l.text))) {
        if (selfCheckEmittedLine !== null) {
          throw createDuplicateIdError('SELF-CHECK', selfCheckEmittedLine, curSelf.sectionLineNumber);
        }
        selfCheckEmittedLine = curSelf.sectionLineNumber;
        rawItems.push(curSelf);
      }
      curSelf = null;
    }
  };

  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i];
    const hasLeadingBom = i === 0 && line.text.startsWith('\uFEFF');
    const colOffset = hasLeadingBom ? 1 : 0;
    const text = hasLeadingBom ? line.text.slice(1) : line.text;
    const cleanLine = hasLeadingBom ? { ...line, start: line.start + colOffset, text } : line;

    if (fence) {
      if (mode === 'body' && curBeat) curBeat.bodyLines.push(cleanLine);
      else if (mode === 'cover' && curCover) curCover.lines.push(cleanLine);
      else if (mode === 'self_check' && curSelf) curSelf.lines.push(cleanLine);
      if (isFenceClose(text, fence)) fence = null;
      continue;
    }

    const openedFence = matchFenceOpen(text);
    if (openedFence) {
      fence = openedFence;
      if (mode === 'body') {
        if (!curBeat) {
          curBeat = {
            kind: 'beat',
            explicitId: null,
            heading: '引言',
            headingLevel: 3,
            headingMarker: '### ',
            hasHeadingLine: false,
            headingLine: null,
            headingStart: null,
            headingEnd: null,
            bodyLines: [cleanLine],
            lineNumber: line.lineNumber
          };
        } else {
          curBeat.bodyLines.push(cleanLine);
        }
      } else if (mode === 'cover' && curCover) {
        curCover.lines.push(cleanLine);
      } else if (mode === 'self_check' && curSelf) {
        curSelf.lines.push(cleanLine);
      }
      continue;
    }

    if (/^[ ]{0,3}##\s*候选标题/.test(text)) {
      flushCurrent();
      mode = 'titles';
      continue;
    }
    if (/^[ ]{0,3}##\s*封面文案/.test(text)) {
      flushCurrent();
      mode = 'cover';
      curCover = { kind: 'cover', sectionLineNumber: line.lineNumber, lines: [] };
      continue;
    }
    if (/^[ ]{0,3}##\s*正文/.test(text)) {
      flushCurrent();
      mode = 'body';
      continue;
    }
    if (/^[ ]{0,3}##\s*自检/.test(text)) {
      flushCurrent();
      mode = 'self_check';
      curSelf = { kind: 'self_check', sectionLineNumber: line.lineNumber, lines: [] };
      continue;
    }
    if (/^[ ]{0,3}##(?:[ \t]|$)/.test(text)) {
      flushCurrent();
      mode = 'other';
      continue;
    }

    if (mode === 'preamble' || mode === 'other') {
      continue;
    }

    if (mode === 'titles') {
      const m = TITLE_ITEM_RE.exec(text);
      if (m) {
        titleNum++;
        const nodeId = `TITLE-${String(titleNum).padStart(2, '0')}`;
        const contentStart = line.start + colOffset + m[1].length;
        const contentEnd = contentStart + m[2].length;
        rawItems.push({
          kind: 'title',
          nodeId,
          content: m[2],
          nodeStart: line.start + colOffset,
          nodeEnd: line.end,
          headingStart: null,
          headingEnd: null,
          contentStart,
          contentEnd,
          lineNumber: line.lineNumber
        });
      }
    } else if (mode === 'cover') {
      if (curCover) curCover.lines.push(cleanLine);
    } else if (mode === 'self_check') {
      if (curSelf) curSelf.lines.push(cleanLine);
    } else if (mode === 'body') {
      const h3 = H3_HEADING_RE.exec(text);
      if (h3) {
        flushCurrent();
        const heading = h3[2];
        const headingStart = line.start + colOffset + h3[1].length;
        const headingEnd = headingStart + heading.length;
        const explicitId = extractExplicitBeatId(heading);
        if (explicitId) {
          if (explicitLines.has(explicitId)) {
            throw createDuplicateIdError(explicitId, explicitLines.get(explicitId), line.lineNumber);
          }
          explicitLines.set(explicitId, line.lineNumber);
        }
        curBeat = {
          kind: 'beat',
          explicitId,
          heading,
          headingLevel: 3,
          headingMarker: h3[1],
          hasHeadingLine: true,
          headingLine: cleanLine,
          headingStart,
          headingEnd,
          bodyLines: [],
          lineNumber: line.lineNumber
        };
      } else if (curBeat) {
        curBeat.bodyLines.push(cleanLine);
      } else if (/\S/.test(text)) {
        curBeat = {
          kind: 'beat',
          explicitId: null,
          heading: '引言',
          headingLevel: 3,
          headingMarker: '### ',
          hasHeadingLine: false,
          headingLine: null,
          headingStart: null,
          headingEnd: null,
          bodyLines: [cleanLine],
          lineNumber: line.lineNumber
        };
      }
    }
  }
  flushCurrent();

  return {
    rawItems,
    explicitLines,
    headingStructure: { mode: 'wechat-h3', primaryLevel: 3, levels: [3], hasDocTitle: false }
  };
}

/**
 * Generic / PRD / Feishu sectioned Markdown parser with automatic H1-H4 structure detection
 * and byte-identical span slicing.
 */
function parseSectionedMarkdownRawItems(lines, startLineIdx, profile, lockOpts = {}) {
  const allowCallouts = Boolean(profile.calloutBlocks);
  const foundHeadings = [];
  let fence = null;
  let inCallout = false;

  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i];
    const hasLeadingBom = i === 0 && line.text.startsWith('\uFEFF');
    const colOffset = hasLeadingBom ? 1 : 0;
    const text = hasLeadingBom ? line.text.slice(1) : line.text;

    if (fence) {
      if (isFenceClose(text, fence)) fence = null;
      continue;
    }
    const openedFence = matchFenceOpen(text);
    if (openedFence) {
      fence = openedFence;
      continue;
    }
    if (allowCallouts) {
      if (inCallout) {
        if (CALLOUT_CLOSE_RE.test(text)) inCallout = false;
        continue;
      }
      if (CALLOUT_OPEN_RE.test(text) && hasClosingCalloutAhead(lines, i)) {
        inCallout = true;
        continue;
      }
    }

    const hm = ATX_H1_H4_RE.exec(text);
    if (hm) {
      foundHeadings.push({
        lineIdx: i,
        line,
        hasLeadingBom,
        colOffset,
        prefix: hm[1],
        level: hm[2].length,
        heading: hm[3]
      });
    }
  }

  // Check approval lock on a sole H1 BEFORE treating it as an unlocked document title with separate body
  const soleH1IsAutoLocked =
    foundHeadings.length > 0 &&
    foundHeadings[0].level === 1 &&
    shouldAutoLockSection(profile, foundHeadings[0].heading, lockOpts);
  const headingStructure = detectHeadingStructure(foundHeadings, {
    treatSingleH1AsTitle: !soleH1IsAutoLocked
  });
  const docTitleHeading = headingStructure.hasDocTitle ? foundHeadings[0] : null;
  const sectionHeadingByLine = new Map();
  const sectionHeadings = headingStructure.hasDocTitle ? foundHeadings.slice(1) : foundHeadings;
  for (const h of sectionHeadings) {
    sectionHeadingByLine.set(h.lineIdx, h);
  }

  const rawItems = [];
  const explicitLines = new Map();
  let curSection = null;
  let bodyScanStart = startLineIdx;

  if (docTitleHeading) {
    const { line, colOffset, prefix, heading } = docTitleHeading;
    const contentStart = line.start + colOffset + prefix.length;
    const contentEnd = contentStart + heading.length;
    rawItems.push({
      kind: 'title',
      nodeId: 'TITLE-01',
      content: heading,
      headingLevel: 1,
      nodeStart: line.start + colOffset,
      nodeEnd: line.end,
      headingStart: null,
      headingEnd: null,
      contentStart,
      contentEnd,
      lineNumber: line.lineNumber
    });
    bodyScanStart = docTitleHeading.lineIdx + 1;
  }

  const flushSection = () => {
    if (curSection) {
      rawItems.push(curSection);
      curSection = null;
    }
  };

  for (let i = bodyScanStart; i < lines.length; i++) {
    const line = lines[i];
    const hasLeadingBom = i === 0 && line.text.startsWith('\uFEFF');
    const colOffset = hasLeadingBom ? 1 : 0;
    const text = hasLeadingBom ? line.text.slice(1) : line.text;
    const cleanLine = hasLeadingBom ? { ...line, start: line.start + colOffset, text } : line;

    const sh = sectionHeadingByLine.get(i);
    if (sh) {
      flushSection();
      const heading = sh.heading;
      const headingStart = line.start + sh.colOffset + sh.prefix.length;
      const headingEnd = headingStart + heading.length;
      const explicitId = extractExplicitNodeId(heading, profile.explicitIdPrefixes);
      if (explicitId) {
        if (explicitLines.has(explicitId)) {
          throw createDuplicateIdError(explicitId, explicitLines.get(explicitId), line.lineNumber);
        }
        explicitLines.set(explicitId, line.lineNumber);
      }
      curSection = {
        kind: 'section',
        explicitId,
        heading,
        headingLevel: sh.level,
        headingMarker: sh.prefix,
        hasHeadingLine: true,
        headingLine: cleanLine,
        headingStart,
        headingEnd,
        bodyLines: [],
        lineNumber: line.lineNumber
      };
      continue;
    }

    if (curSection) {
      curSection.bodyLines.push(cleanLine);
    } else if (/\S/.test(text)) {
      const defaultIntroHeading = /[\u4e00-\u9fff]/.test(text) ? '导语' : 'Introduction';
      curSection = {
        kind: 'section',
        explicitId: null,
        heading: defaultIntroHeading,
        headingLevel: headingStructure.primaryLevel || 2,
        headingMarker: `${'#'.repeat(headingStructure.primaryLevel || 2)} `,
        hasHeadingLine: false,
        headingLine: null,
        headingStart: null,
        headingEnd: null,
        bodyLines: [cleanLine],
        lineNumber: line.lineNumber
      };
    }
  }
  flushSection();

  return { rawItems, explicitLines, headingStructure };
}

/**
 * Xiaohongshu short social note parser: detects title / cover / body sections / trailing hashtag block
 * with byte-identical span slicing.
 */
function parseXiaohongshuRawItems(lines, startLineIdx, profile, lockOpts = {}) {
  const rawItems = [];
  const explicitLines = new Map();
  let titleNum = 0;
  let coverEmittedLine = null;
  let tagsEmittedLine = null;
  let mode = 'body';
  let curSection = null;
  let curCover = null;
  let curTags = null;
  let fence = null;
  const headingLevelsSeen = new Set();
  let hasDocTitle = false;

  // Count H1 headings outside code fences to determine whether leading H1 is the note title
  let h1Count = 0;
  let firstH1LineIdx = -1;
  {
    let f = null;
    for (let i = startLineIdx; i < lines.length; i++) {
      const text = i === 0 && lines[i].text.startsWith('\uFEFF') ? lines[i].text.slice(1) : lines[i].text;
      if (f) {
        if (isFenceClose(text, f)) f = null;
        continue;
      }
      const op = matchFenceOpen(text);
      if (op) {
        f = op;
        continue;
      }
      const hm = ATX_H1_H4_RE.exec(text);
      if (hm && hm[2].length === 1) {
        h1Count++;
        if (firstH1LineIdx === -1) firstH1LineIdx = i;
      }
    }
  }

  const flushCurrent = () => {
    if (curSection) {
      rawItems.push(curSection);
      curSection = null;
    }
    if (curCover) {
      if (curCover.lines.some((l) => /\S/.test(l.text))) {
        if (coverEmittedLine !== null) {
          throw createDuplicateIdError('COVER', coverEmittedLine, curCover.sectionLineNumber);
        }
        coverEmittedLine = curCover.sectionLineNumber;
        rawItems.push(curCover);
      }
      curCover = null;
    }
    if (curTags) {
      if (curTags.lines.some((l) => /\S/.test(l.text))) {
        if (tagsEmittedLine !== null) {
          throw createDuplicateIdError('TAGS', tagsEmittedLine, curTags.sectionLineNumber);
        }
        tagsEmittedLine = curTags.sectionLineNumber;
        rawItems.push(curTags);
      }
      curTags = null;
    }
  };

  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i];
    const hasLeadingBom = i === 0 && line.text.startsWith('\uFEFF');
    const colOffset = hasLeadingBom ? 1 : 0;
    const text = hasLeadingBom ? line.text.slice(1) : line.text;
    const cleanLine = hasLeadingBom ? { ...line, start: line.start + colOffset, text } : line;

    if (fence) {
      if (mode === 'body' && curSection) curSection.bodyLines.push(cleanLine);
      else if (mode === 'cover' && curCover) curCover.lines.push(cleanLine);
      else if (mode === 'tags' && curTags) curTags.lines.push(cleanLine);
      if (isFenceClose(text, fence)) fence = null;
      continue;
    }

    const openedFence = matchFenceOpen(text);
    if (openedFence) {
      fence = openedFence;
      if (mode === 'body') {
        if (!curSection) {
          curSection = {
            kind: 'section',
            explicitId: null,
            heading: '正文',
            headingLevel: 2,
            headingMarker: '## ',
            hasHeadingLine: false,
            headingLine: null,
            headingStart: null,
            headingEnd: null,
            bodyLines: [cleanLine],
            lineNumber: line.lineNumber
          };
        } else {
          curSection.bodyLines.push(cleanLine);
        }
      } else if (mode === 'cover' && curCover) {
        curCover.lines.push(cleanLine);
      } else if (mode === 'tags' && curTags) {
        curTags.lines.push(cleanLine);
      }
      continue;
    }

    // Single leading H1 as note title (unless approval-locked, in which case keep as locked section with its body)
    if (h1Count === 1 && i === firstH1LineIdx) {
      const hm = ATX_H1_H4_RE.exec(text);
      if (hm && !shouldAutoLockSection(profile, hm[3], lockOpts)) {
        flushCurrent();
        titleNum++;
        hasDocTitle = true;
        const contentStart = line.start + colOffset + hm[1].length;
        const contentEnd = contentStart + hm[3].length;
        rawItems.push({
          kind: 'title',
          nodeId: `TITLE-${String(titleNum).padStart(2, '0')}`,
          content: hm[3],
          headingLevel: 1,
          nodeStart: line.start + colOffset,
          nodeEnd: line.end,
          headingStart: null,
          headingEnd: null,
          contentStart,
          contentEnd,
          lineNumber: line.lineNumber
        });
        mode = 'body';
        continue;
      }
    }

    if (/^[ ]{0,3}##\s*(?:候选标题|笔记标题|标题)(?:[ \t]|$)/.test(text)) {
      flushCurrent();
      mode = 'titles';
      continue;
    }
    if (/^[ ]{0,3}##\s*(?:封面文案|封面图|封面)(?:[ \t]|$)/.test(text)) {
      flushCurrent();
      mode = 'cover';
      curCover = { kind: 'cover', sectionLineNumber: line.lineNumber, lines: [] };
      continue;
    }
    if (/^[ ]{0,3}##\s*(?:话题标签|标签|话题)(?:[ \t]|$)/.test(text)) {
      flushCurrent();
      mode = 'tags';
      curTags = { kind: 'tags', sectionLineNumber: line.lineNumber, lines: [], inlineHashtagBlock: false };
      continue;
    }
    if (/^[ ]{0,3}##\s*正文(?:[ \t]|$)/.test(text)) {
      flushCurrent();
      mode = 'body';
      continue;
    }

    const hm = ATX_H1_H4_RE.exec(text);
    if (hm) {
      flushCurrent();
      mode = 'body';
      const level = hm[2].length;
      headingLevelsSeen.add(level);
      const heading = hm[3];
      const headingStart = line.start + colOffset + hm[1].length;
      const headingEnd = headingStart + heading.length;
      const explicitId = extractExplicitNodeId(heading, profile.explicitIdPrefixes);
      if (explicitId) {
        if (explicitLines.has(explicitId)) {
          throw createDuplicateIdError(explicitId, explicitLines.get(explicitId), line.lineNumber);
        }
        explicitLines.set(explicitId, line.lineNumber);
      }
      curSection = {
        kind: 'section',
        explicitId,
        heading,
        headingLevel: level,
        headingMarker: hm[1],
        hasHeadingLine: true,
        headingLine: cleanLine,
        headingStart,
        headingEnd,
        bodyLines: [],
        lineNumber: line.lineNumber
      };
      continue;
    }

    if (mode === 'titles') {
      const m = TITLE_ITEM_RE.exec(text);
      if (m) {
        titleNum++;
        const contentStart = line.start + colOffset + m[1].length;
        const contentEnd = contentStart + m[2].length;
        rawItems.push({
          kind: 'title',
          nodeId: `TITLE-${String(titleNum).padStart(2, '0')}`,
          content: m[2],
          nodeStart: line.start + colOffset,
          nodeEnd: line.end,
          headingStart: null,
          headingEnd: null,
          contentStart,
          contentEnd,
          lineNumber: line.lineNumber
        });
      } else if (/\S/.test(text)) {
        const trimmed = text.trim();
        const leadSpaces = text.indexOf(trimmed);
        titleNum++;
        const contentStart = line.start + colOffset + leadSpaces;
        const contentEnd = contentStart + trimmed.length;
        rawItems.push({
          kind: 'title',
          nodeId: `TITLE-${String(titleNum).padStart(2, '0')}`,
          content: trimmed,
          nodeStart: line.start + colOffset,
          nodeEnd: line.end,
          headingStart: null,
          headingEnd: null,
          contentStart,
          contentEnd,
          lineNumber: line.lineNumber
        });
      }
    } else if (mode === 'cover') {
      if (curCover) curCover.lines.push(cleanLine);
    } else if (mode === 'tags') {
      if (curTags) curTags.lines.push(cleanLine);
    } else if (mode === 'body') {
      if (curSection) {
        curSection.bodyLines.push(cleanLine);
      } else if (/\S/.test(text)) {
        curSection = {
          kind: 'section',
          explicitId: null,
          heading: '正文',
          headingLevel: 2,
          headingMarker: '## ',
          hasHeadingLine: false,
          headingLine: null,
          headingStart: null,
          headingEnd: null,
          bodyLines: [cleanLine],
          lineNumber: line.lineNumber
        };
      }
    }
  }
  flushCurrent();

  // If no explicit ## 标签 section was present, peel off trailing hashtag line(s) from the final body section
  if (tagsEmittedLine === null && rawItems.length > 0) {
    const last = rawItems[rawItems.length - 1];
    if (last.kind === 'section' && last.bodyLines.length > 0) {
      let endIdx = last.bodyLines.length - 1;
      while (endIdx >= 0 && !/\S/.test(last.bodyLines[endIdx].text)) endIdx--;
      let tagStart = endIdx;
      while (tagStart >= 0 && XHS_HASHTAG_ONLY_LINE_RE.test(last.bodyLines[tagStart].text)) {
        tagStart--;
      }
      const firstTagIdx = tagStart + 1;
      if (firstTagIdx <= endIdx) {
        const peeledTagLines = last.bodyLines.slice(firstTagIdx, endIdx + 1);
        const remainingBodyLines = last.bodyLines.slice(0, firstTagIdx);
        // Only peel if either the section has a heading line OR there is remaining non-empty body
        const hasRemainingBody = remainingBodyLines.some((l) => /\S/.test(l.text));
        if (hasRemainingBody || last.hasHeadingLine) {
          last.bodyLines = remainingBodyLines;
          rawItems.push({
            kind: 'tags',
            sectionLineNumber: peeledTagLines[0].lineNumber,
            lines: peeledTagLines,
            inlineHashtagBlock: true
          });
        } else {
          // The entire unnamed trailing block was tags; convert it directly into TAGS
          rawItems[rawItems.length - 1] = {
            kind: 'tags',
            sectionLineNumber: peeledTagLines[0].lineNumber,
            lines: peeledTagLines,
            inlineHashtagBlock: true
          };
        }
      }
    }
  }

  const levels = [...headingLevelsSeen].sort((a, b) => a - b);
  const headingStructure = {
    mode: levels.length === 0 ? 'flat' : (levels.length === 1 ? `h${levels[0]}` : 'mixed-tree'),
    primaryLevel: levels.length > 0 ? levels[0] : null,
    levels,
    hasDocTitle
  };

  return { rawItems, explicitLines, headingStructure };
}

/**
 * Parses Markdown into an addressable Beat/Section AST + bidirectional dependency DAG
 * while preserving exact raw character spans for byte-identical round-trips and surgical splicing.
 */
function parseBeatGraph(markdown, {
  lockedNodeIds = [],
  profile = 'auto',
  anchorPrefixes = null,
  autoLockApprovedSections = true,
  lockAcceptanceSections = false
} = {}) {
  const rawSource = String(markdown ?? '');
  const locked = new Set(lockedNodeIds);
  const lines = scanLines(rawSource);
  const firstEolLine = lines.find((l) => l.eol);
  const docEol = firstEolLine ? firstEolLine.eol : '\n';

  // Detect optional YAML frontmatter at top of document (preserved untouched in rawSource)
  let startLineIdx = 0;
  if (lines.length > 0 && /^\uFEFF?---[ \t]*$/.test(lines[0].text)) {
    for (let k = 1; k < lines.length; k++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[k].text)) {
        startLineIdx = k + 1;
        break;
      }
    }
  }

  const resolved = resolveDocumentProfile(rawSource, profile);
  const activeProfile = resolved.profile;
  const effectiveAnchorPrefixes = Array.isArray(anchorPrefixes) && anchorPrefixes.length > 0
    ? [...new Set(anchorPrefixes.map((p) => String(p).trim()).filter(Boolean))]
    : activeProfile.anchorPrefixes;

  const lockOpts = { autoLockApprovedSections, lockAcceptanceSections };
  let parsed;
  if (activeProfile.parserMode === 'wechat-draft') {
    parsed = parseWechatRawItems(lines, startLineIdx);
  } else if (activeProfile.parserMode === 'xiaohongshu-post') {
    parsed = parseXiaohongshuRawItems(lines, startLineIdx, activeProfile, lockOpts);
  } else {
    parsed = parseSectionedMarkdownRawItems(lines, startLineIdx, activeProfile, lockOpts);
  }

  const { rawItems, explicitLines, headingStructure } = parsed;

  // Pass 2: Allocate collision-free generated section/beat IDs skipping ALL explicit IDs
  const usedIds = new Set(explicitLines.keys());
  const idPrefix = activeProfile.nodeIdPrefix || (activeProfile.parserMode === 'wechat-draft' ? 'BEAT' : 'SEC');
  let nextSeq = 1;
  const allocateSectionId = () => {
    let candidate;
    do {
      candidate = `${idPrefix}-${String(nextSeq).padStart(2, '0')}`;
      nextSeq++;
    } while (usedIds.has(candidate));
    usedIds.add(candidate);
    return candidate;
  };

  const nodes = [];
  const sectionStack = [];
  const anchorOpts = { anchorPrefixes: effectiveAnchorPrefixes };

  for (const item of rawItems) {
    if (item.kind === 'title') {
      const node = attachOrigMeta({
        nodeId: item.nodeId,
        kind: 'title',
        heading: null,
        headingLevel: item.headingLevel || null,
        content: item.content,
        anchors: extractAnchors(item.content, anchorOpts),
        nodeRev: revHash(item.content),
        humanLocked: locked.has(item.nodeId),
        nodeStart: item.nodeStart,
        nodeEnd: item.nodeEnd,
        headingStart: null,
        headingEnd: null,
        contentStart: item.contentStart,
        contentEnd: item.contentEnd
      }, {
        heading: null,
        content: item.content,
        hasHeadingLine: false,
        isEmptyBody: false
      });
      nodes.push(node);
    } else if (item.kind === 'cover' || item.kind === 'self_check' || item.kind === 'tags') {
      const { firstIdx, lastIdx } = trimNonEmptyRange(item.lines);
      if (firstIdx === -1) continue;
      let contentStart = item.lines[firstIdx].start;
      if (contentStart === 0 && rawSource.startsWith('\uFEFF')) contentStart = 1;
      const contentEnd = item.lines[lastIdx].end;
      const content = rawSource.slice(contentStart, contentEnd).replace(/\r\n/g, '\n');
      const nodeId = item.kind === 'cover' ? 'COVER' : (item.kind === 'tags' ? 'TAGS' : 'SELF-CHECK');
      const node = attachOrigMeta({
        nodeId,
        kind: item.kind,
        heading: null,
        content,
        anchors: extractAnchors(content, anchorOpts),
        nodeRev: revHash(content),
        humanLocked: locked.has(nodeId),
        nodeStart: contentStart,
        nodeEnd: contentEnd,
        headingStart: null,
        headingEnd: null,
        contentStart,
        contentEnd
      }, {
        heading: null,
        content,
        hasHeadingLine: false,
        isEmptyBody: false,
        inlineHashtagBlock: Boolean(item.inlineHashtagBlock)
      });
      nodes.push(node);
    } else if (isSectionNodeKind(item.kind)) {
      const nodeId = item.explicitId || allocateSectionId();
      const { firstIdx, lastIdx } = trimNonEmptyRange(item.bodyLines);

      let contentStart;
      let contentEnd;
      let content;
      let nodeStart;
      let nodeEnd;
      let isEmptyBody = false;

      if (firstIdx !== -1) {
        contentStart = item.bodyLines[firstIdx].start;
        if (contentStart === 0 && rawSource.startsWith('\uFEFF')) contentStart = 1;
        contentEnd = item.bodyLines[lastIdx].end;
        content = rawSource.slice(contentStart, contentEnd).replace(/\r\n/g, '\n');
        nodeStart = item.hasHeadingLine ? item.headingLine.start : contentStart;
        nodeEnd = contentEnd;
      } else {
        contentStart = item.headingLine.end;
        contentEnd = item.headingLine.end;
        content = '';
        nodeStart = item.headingLine.start;
        nodeEnd = item.headingLine.end;
        isEmptyBody = true;
      }

      // Maintain parent hierarchy and propagate approval locks down nested subsections
      const level = item.headingLevel || 3;
      let parentSectionId = null;
      let parentAutoLocked = false;
      const directAutoLocked = shouldAutoLockSection(activeProfile, item.heading, lockOpts);
      if (item.kind === 'section' && item.hasHeadingLine) {
        while (sectionStack.length > 0 && sectionStack[sectionStack.length - 1].level >= level) {
          sectionStack.pop();
        }
        const parentEntry = sectionStack.length > 0 ? sectionStack[sectionStack.length - 1] : null;
        parentSectionId = parentEntry ? parentEntry.nodeId : null;
        parentAutoLocked = Boolean(parentEntry && parentEntry.autoLocked);
      }
      const autoLocked = directAutoLocked || parentAutoLocked;
      if (item.kind === 'section' && item.hasHeadingLine) {
        sectionStack.push({ nodeId, level, heading: item.heading, autoLocked });
      }

      const anchors = extractAnchors(`${item.heading}\n${content}`, anchorOpts);
      const nodeData = {
        nodeId,
        kind: item.kind,
        heading: item.heading,
        content,
        anchors,
        nodeRev: revHash(`${item.heading}\n${content}`),
        humanLocked: locked.has(nodeId) || autoLocked,
        nodeStart,
        nodeEnd,
        headingStart: item.headingStart,
        headingEnd: item.headingEnd,
        contentStart,
        contentEnd
      };

      if (item.kind === 'section') {
        nodeData.headingLevel = level;
        nodeData.parentSectionId = parentSectionId;
        if (autoLocked) {
          nodeData.autoLocked = true;
        }
      }

      const node = attachOrigMeta(nodeData, {
        heading: item.heading,
        content,
        hasHeadingLine: item.hasHeadingLine,
        headingMarker: item.headingMarker || `${'#'.repeat(level)} `,
        isEmptyBody
      });
      nodes.push(node);
    }
  }

  // Build O(1) bidirectional dependency index: refId -> nodeId[]
  const reverseDeps = {};
  const nodeMap = {};
  for (const n of nodes) {
    if (Object.prototype.hasOwnProperty.call(nodeMap, n.nodeId)) {
      throw new Error(`Duplicate node ID "${n.nodeId}" encountered while building Beat AST`);
    }
    nodeMap[n.nodeId] = n;
    for (const refId of n.anchors.all) {
      if (!reverseDeps[refId]) reverseDeps[refId] = [];
      reverseDeps[refId].push(n.nodeId);
    }
  }

  return {
    docRev: revHash(nodes.map((n) => `${n.nodeId}:${n.nodeRev}`).join('|')),
    profileId: activeProfile.id,
    profile: activeProfile,
    headingStructure,
    anchorPrefixes: effectiveAnchorPrefixes,
    rawSource,
    eol: docEol,
    nodes,
    nodeMap,
    reverseDeps
  };
}

/**
 * Fallback clean Markdown renderer for synthetic graphs created without rawSource.
 */
function renderSyntheticBeatGraph(graph) {
  const isWechat = !graph.profileId || graph.profileId === 'wechat-draft';
  const titles = graph.nodes.filter((n) => n.kind === 'title');
  const cover = graph.nodes.find((n) => n.kind === 'cover');
  const sections = graph.nodes.filter((n) => isSectionNodeKind(n.kind));
  const tags = graph.nodes.find((n) => n.kind === 'tags');
  const self = graph.nodes.find((n) => n.kind === 'self_check');

  const out = [];
  if (isWechat) {
    if (titles.length) {
      out.push('## 候选标题');
      titles.forEach((t, i) => out.push(`${i + 1}. ${t.content}`));
      out.push('');
    }
    if (cover) {
      out.push('## 封面文案');
      out.push(cover.content);
      out.push('');
    }
    if (sections.length) {
      out.push('## 正文');
      sections.forEach((b, i) => {
        out.push(`### ${b.heading}`);
        out.push(b.content);
        if (i < sections.length - 1) out.push('');
      });
      out.push('');
    }
    if (self) {
      out.push('## 自检与保守处理说明');
      out.push(self.content);
    }
  } else {
    if (titles.length === 1 && titles[0].headingLevel === 1) {
      out.push(`# ${titles[0].content}`);
      out.push('');
    } else if (titles.length) {
      out.push('## 标题');
      titles.forEach((t, i) => out.push(`${i + 1}. ${t.content}`));
      out.push('');
    }
    if (cover) {
      out.push('## 封面图');
      out.push(cover.content);
      out.push('');
    }
    sections.forEach((s, i) => {
      const hashes = '#'.repeat(s.headingLevel || 2);
      out.push(`${hashes} ${s.heading}`);
      if (s.content) out.push(s.content);
      if (i < sections.length - 1) out.push('');
    });
    if (tags) {
      out.push('');
      out.push(tags.content);
    }
  }
  return out.join('\n').trim() + '\n';
}

/**
 * Surgically splices ONLY changed node spans into graph.rawSource.
 * Guarantees byte-identical round trips when no nodes are modified.
 */
function renderBeatGraph(graph) {
  if (!graph || typeof graph.rawSource !== 'string') {
    return renderSyntheticBeatGraph(graph);
  }

  const rawSource = graph.rawSource;
  const eol = graph.eol || '\n';
  const edits = [];

  for (const n of graph.nodes) {
    const orig = n._orig;
    const hasSpans = Number.isInteger(n.contentStart) && Number.isInteger(n.contentEnd);
    if (!hasSpans) {
      return renderSyntheticBeatGraph(graph);
    }

    const isSec = isSectionNodeKind(n.kind);
    const headingChanged = isSec && orig ? n.heading !== orig.heading : false;
    const contentChanged = orig ? n.content !== orig.content : true;

    if (!headingChanged && !contentChanged) continue;

    if (headingChanged && isSec) {
      if (Number.isInteger(n.headingStart) && Number.isInteger(n.headingEnd)) {
        edits.push({
          start: n.headingStart,
          end: n.headingEnd,
          replacement: String(n.heading ?? '')
        });
      } else {
        // Implicit intro node without an original heading line: prepend heading + content atomically
        const marker = (orig && orig.headingMarker) || '### ';
        const normalizedContent = String(n.content ?? '').replace(/\r\n/g, '\n').replace(/\n/g, eol);
        edits.push({
          start: n.contentStart,
          end: n.contentEnd,
          replacement: `${marker}${String(n.heading ?? '')}${eol}${normalizedContent}`
        });
        continue;
      }
    }

    if (contentChanged) {
      const normalizedContent = String(n.content ?? '').replace(/\r\n/g, '\n').replace(/\n/g, eol);
      if (isSec && orig && orig.isEmptyBody && n.contentStart === n.contentEnd) {
        edits.push({
          start: n.contentStart,
          end: n.contentEnd,
          replacement: normalizedContent ? `${eol}${normalizedContent}` : ''
        });
      } else {
        edits.push({
          start: n.contentStart,
          end: n.contentEnd,
          replacement: normalizedContent
        });
      }
    }
  }

  if (edits.length === 0) {
    return rawSource;
  }

  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let cursor = 0;
  for (const e of edits) {
    if (e.start < cursor) {
      throw new Error(`Overlapping span edit detected at [${e.start}, ${e.end}]`);
    }
    out += rawSource.slice(cursor, e.start) + e.replacement;
    cursor = e.end;
  }
  out += rawSource.slice(cursor);
  return out;
}

module.exports = {
  parseBeatGraph,
  renderBeatGraph,
  extractAnchors,
  revHash,
  matchFenceOpen,
  isFenceClose,
  stripInlineCode,
  stripMarkdownCode,
  extractExplicitBeatId,
  extractExplicitNodeId,
  isSectionNodeKind,
  CALLOUT_OPEN_RE,
  CALLOUT_CLOSE_RE,
  XHS_HASHTAG_ONLY_LINE_RE
};
