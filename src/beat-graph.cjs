'use strict';
const { createHash } = require('node:crypto');

const ANCHOR_RE = /\[(FACT|DEMO|ASSET|GAP)-([A-Za-z0-9_-]+)\]/g;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const TITLE_ITEM_RE = /^([ \t]*(?:\d+(?:[.、][ \t]*|[ \t]+)|[-*+][ \t]+))(\S(?:.*?\S)?)[ \t]*$/;
const H3_HEADING_RE = /^([ ]{0,3}###[ \t]+)(\S(?:.*?\S)?)[ \t]*$/;
const EXPLICIT_BEAT_ID_RE = /\b(BEAT-\d+)\b/;

const revHash = (s) => createHash('sha256').update(String(s || '').replace(/\r\n/g, '\n').trim(), 'utf8').digest('hex').slice(0, 16);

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

function extractExplicitBeatId(heading) {
  const cleaned = stripInlineCode(String(heading ?? ''));
  const m = EXPLICIT_BEAT_ID_RE.exec(cleaned);
  return m ? m[1] : null;
}

function extractAnchors(text) {
  const out = { facts: [], demos: [], assets: [], gaps: [], all: [] };
  const seen = new Set();
  const searchable = stripMarkdownCode(text);
  ANCHOR_RE.lastIndex = 0;
  let m;
  while ((m = ANCHOR_RE.exec(searchable)) !== null) {
    const id = `${m[1]}-${m[2]}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.all.push(id);
    if (m[1] === 'FACT') out.facts.push(id);
    if (m[1] === 'DEMO') out.demos.push(id);
    if (m[1] === 'ASSET') out.assets.push(id);
    if (m[1] === 'GAP') out.gaps.push(id);
  }
  ANCHOR_RE.lastIndex = 0;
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

/**
 * Parses an anchored WeChat draft Markdown into an addressable Beat AST + bidirectional dependency DAG
 * while preserving exact raw character spans for byte-identical round-trips and surgical splicing.
 */
function parseBeatGraph(markdown, { lockedNodeIds = [] } = {}) {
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

  // Determine whether the document explicitly declares a `## 正文` section (outside code fences)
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
  const explicitBeatLines = new Map();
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

    if (fence) {
      if (mode === 'body' && curBeat) curBeat.bodyLines.push(line);
      else if (mode === 'cover' && curCover) curCover.lines.push(line);
      else if (mode === 'self_check' && curSelf) curSelf.lines.push(line);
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
            hasHeadingLine: false,
            headingLine: null,
            headingStart: null,
            headingEnd: null,
            bodyLines: [line],
            lineNumber: line.lineNumber
          };
        } else {
          curBeat.bodyLines.push(line);
        }
      } else if (mode === 'cover' && curCover) {
        curCover.lines.push(line);
      } else if (mode === 'self_check' && curSelf) {
        curSelf.lines.push(line);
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
      if (curCover) curCover.lines.push(line);
    } else if (mode === 'self_check') {
      if (curSelf) curSelf.lines.push(line);
    } else if (mode === 'body') {
      const h3 = H3_HEADING_RE.exec(text);
      if (h3) {
        flushCurrent();
        const heading = h3[2];
        const headingStart = line.start + colOffset + h3[1].length;
        const headingEnd = headingStart + heading.length;
        const explicitId = extractExplicitBeatId(heading);
        if (explicitId) {
          if (explicitBeatLines.has(explicitId)) {
            throw createDuplicateIdError(explicitId, explicitBeatLines.get(explicitId), line.lineNumber);
          }
          explicitBeatLines.set(explicitId, line.lineNumber);
        }
        curBeat = {
          kind: 'beat',
          explicitId,
          heading,
          hasHeadingLine: true,
          headingLine: hasLeadingBom ? { ...line, start: line.start + colOffset } : line,
          headingStart,
          headingEnd,
          bodyLines: [],
          lineNumber: line.lineNumber
        };
      } else if (curBeat) {
        curBeat.bodyLines.push(line);
      } else if (/\S/.test(text)) {
        curBeat = {
          kind: 'beat',
          explicitId: null,
          heading: '引言',
          hasHeadingLine: false,
          headingLine: null,
          headingStart: null,
          headingEnd: null,
          bodyLines: [line],
          lineNumber: line.lineNumber
        };
      }
    }
  }
  flushCurrent();

  // Pass 2: Allocate collision-free generated beat IDs skipping ALL explicit beat IDs
  const usedBeatIds = new Set(explicitBeatLines.keys());
  let nextBeatSeq = 1;
  const allocateBeatId = () => {
    let candidate;
    do {
      candidate = `BEAT-${String(nextBeatSeq).padStart(2, '0')}`;
      nextBeatSeq++;
    } while (usedBeatIds.has(candidate));
    usedBeatIds.add(candidate);
    return candidate;
  };

  const nodes = [];
  for (const item of rawItems) {
    if (item.kind === 'title') {
      const node = attachOrigMeta({
        nodeId: item.nodeId,
        kind: 'title',
        heading: null,
        content: item.content,
        anchors: extractAnchors(item.content),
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
    } else if (item.kind === 'cover' || item.kind === 'self_check') {
      let firstIdx = -1;
      let lastIdx = -1;
      for (let idx = 0; idx < item.lines.length; idx++) {
        if (/\S/.test(item.lines[idx].text)) {
          if (firstIdx === -1) firstIdx = idx;
          lastIdx = idx;
        }
      }
      if (firstIdx === -1) continue;
      const contentStart = item.lines[firstIdx].start;
      const contentEnd = item.lines[lastIdx].end;
      const content = rawSource.slice(contentStart, contentEnd).replace(/\r\n/g, '\n');
      const nodeId = item.kind === 'cover' ? 'COVER' : 'SELF-CHECK';
      const node = attachOrigMeta({
        nodeId,
        kind: item.kind,
        heading: null,
        content,
        anchors: extractAnchors(content),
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
        isEmptyBody: false
      });
      nodes.push(node);
    } else if (item.kind === 'beat') {
      const nodeId = item.explicitId || allocateBeatId();
      let firstIdx = -1;
      let lastIdx = -1;
      for (let idx = 0; idx < item.bodyLines.length; idx++) {
        if (/\S/.test(item.bodyLines[idx].text)) {
          if (firstIdx === -1) firstIdx = idx;
          lastIdx = idx;
        }
      }
      let contentStart;
      let contentEnd;
      let content;
      let nodeStart;
      let nodeEnd;
      let isEmptyBody = false;

      if (firstIdx !== -1) {
        contentStart = item.bodyLines[firstIdx].start;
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

      const anchors = extractAnchors(`${item.heading}\n${content}`);
      const node = attachOrigMeta({
        nodeId,
        kind: 'beat',
        heading: item.heading,
        content,
        anchors,
        nodeRev: revHash(`${item.heading}\n${content}`),
        humanLocked: locked.has(nodeId),
        nodeStart,
        nodeEnd,
        headingStart: item.headingStart,
        headingEnd: item.headingEnd,
        contentStart,
        contentEnd
      }, {
        heading: item.heading,
        content,
        hasHeadingLine: item.hasHeadingLine,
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
  const titles = graph.nodes.filter((n) => n.kind === 'title');
  const cover = graph.nodes.find((n) => n.kind === 'cover');
  const beats = graph.nodes.filter((n) => n.kind === 'beat');
  const self = graph.nodes.find((n) => n.kind === 'self_check');

  const out = [];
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
  if (beats.length) {
    out.push('## 正文');
    beats.forEach((b, i) => {
      out.push(`### ${b.heading}`);
      out.push(b.content);
      if (i < beats.length - 1) out.push('');
    });
    out.push('');
  }
  if (self) {
    out.push('## 自检与保守处理说明');
    out.push(self.content);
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

    const headingChanged = n.kind === 'beat' && orig ? n.heading !== orig.heading : false;
    const contentChanged = orig ? n.content !== orig.content : true;

    if (!headingChanged && !contentChanged) continue;

    if (headingChanged && n.kind === 'beat') {
      if (Number.isInteger(n.headingStart) && Number.isInteger(n.headingEnd)) {
        edits.push({
          start: n.headingStart,
          end: n.headingEnd,
          replacement: String(n.heading ?? '')
        });
      } else {
        // Implicit intro beat without an original `###` line: prepend heading + content atomically
        const normalizedContent = String(n.content ?? '').replace(/\r\n/g, '\n').replace(/\n/g, eol);
        edits.push({
          start: n.contentStart,
          end: n.contentEnd,
          replacement: `### ${String(n.heading ?? '')}${eol}${normalizedContent}`
        });
        continue;
      }
    }

    if (contentChanged) {
      const normalizedContent = String(n.content ?? '').replace(/\r\n/g, '\n').replace(/\n/g, eol);
      if (n.kind === 'beat' && orig && orig.isEmptyBody && n.contentStart === n.contentEnd) {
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
  extractExplicitBeatId
};
