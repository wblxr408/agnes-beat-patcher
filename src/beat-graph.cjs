'use strict';
const { createHash } = require('node:crypto');

const ANCHOR_RE = /\[(FACT|DEMO|ASSET|GAP)-([A-Za-z0-9_-]+)\]/g;
const revHash = (s) => createHash('sha256').update(String(s || '').replace(/\r\n/g, '\n').trim(), 'utf8').digest('hex').slice(0, 16);

function extractAnchors(text) {
  const out = { facts: [], demos: [], assets: [], gaps: [], all: [] };
  const seen = new Set();
  let m;
  while ((m = ANCHOR_RE.exec(String(text || ''))) !== null) {
    const id = `${m[1]}-${m[2]}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.all.push(id);
    if (m[1] === 'FACT') out.facts.push(id);
    if (m[1] === 'DEMO') out.demos.push(id);
    if (m[1] === 'ASSET') out.assets.push(id);
    if (m[1] === 'GAP') out.gaps.push(id);
  }
  return out;
}

/**
 * Parses an anchored WeChat draft Markdown into an addressable Beat AST + bidirectional dependency DAG.
 */
function parseBeatGraph(markdown, { lockedNodeIds = [] } = {}) {
  const locked = new Set(lockedNodeIds);
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const nodes = [];
  let mode = 'body';
  let curBeat = null;
  let beatNum = 0;
  let titleNum = 0;
  const coverLines = [];
  const selfLines = [];

  const flushBeat = () => {
    if (!curBeat) return;
    const content = curBeat.lines.join('\n').trim();
    const anchors = extractAnchors(curBeat.heading + '\n' + content);
    nodes.push({
      nodeId: curBeat.nodeId,
      kind: 'beat',
      heading: curBeat.heading,
      content,
      anchors,
      nodeRev: revHash(`${curBeat.heading}\n${content}`),
      humanLocked: locked.has(curBeat.nodeId)
    });
    curBeat = null;
  };

  for (const raw of lines) {
    const t = raw.trim();
    if (/^##\s*候选标题/.test(t)) { flushBeat(); mode = 'titles'; continue; }
    if (/^##\s*封面文案/.test(t)) { flushBeat(); mode = 'cover'; continue; }
    if (/^##\s*正文/.test(t)) { flushBeat(); mode = 'body'; continue; }
    if (/^##\s*自检/.test(t)) { flushBeat(); mode = 'self_check'; continue; }

    if (mode === 'titles') {
      const m = t.match(/^(?:\d+[.、\s]+|[-*]\s+)(.+)$/);
      if (m) {
        titleNum++;
        const nodeId = `TITLE-${String(titleNum).padStart(2, '0')}`;
        const text = m[1].trim();
        nodes.push({ nodeId, kind: 'title', heading: null, content: text, anchors: extractAnchors(text), nodeRev: revHash(text), humanLocked: locked.has(nodeId) });
      }
    } else if (mode === 'cover') {
      if (t) coverLines.push(t);
    } else if (mode === 'self_check') {
      selfLines.push(raw);
    } else if (mode === 'body') {
      const h3 = t.match(/^###\s+(.+)$/);
      if (h3) {
        flushBeat();
        beatNum++;
        const explicitId = h3[1].match(/\b(BEAT-\d+)\b/);
        const nodeId = explicitId ? explicitId[1] : `BEAT-${String(beatNum).padStart(2, '0')}`;
        curBeat = { nodeId, heading: h3[1].trim(), lines: [] };
      } else if (curBeat) {
        curBeat.lines.push(raw);
      } else if (t) {
        beatNum++;
        curBeat = { nodeId: `BEAT-${String(beatNum).padStart(2, '0')}`, heading: '引言', lines: [raw] };
      }
    }
  }
  flushBeat();

  if (coverLines.length) {
    const text = coverLines.join(' ').trim();
    nodes.push({ nodeId: 'COVER', kind: 'cover', heading: null, content: text, anchors: extractAnchors(text), nodeRev: revHash(text), humanLocked: locked.has('COVER') });
  }
  if (selfLines.some((x) => x.trim())) {
    const text = selfLines.join('\n').trim();
    nodes.push({ nodeId: 'SELF-CHECK', kind: 'self_check', heading: null, content: text, anchors: extractAnchors(text), nodeRev: revHash(text), humanLocked: locked.has('SELF-CHECK') });
  }

  // Build O(1) bidirectional dependency index: refId -> Set<nodeId>
  const reverseDeps = {};
  const nodeMap = {};
  for (const n of nodes) {
    nodeMap[n.nodeId] = n;
    for (const refId of n.anchors.all) {
      if (!reverseDeps[refId]) reverseDeps[refId] = [];
      reverseDeps[refId].push(n.nodeId);
    }
  }

  return {
    docRev: revHash(nodes.map((n) => `${n.nodeId}:${n.nodeRev}`).join('|')),
    nodes,
    nodeMap,
    reverseDeps
  };
}

/**
 * Deterministically re-render Beat AST back to clean Markdown without perturbing untouched nodes.
 */
function renderBeatGraph(graph) {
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

module.exports = { parseBeatGraph, renderBeatGraph, extractAnchors, revHash };
