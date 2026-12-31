'use strict';

/**
 * Splits text into normalized lines while noting whether the text ends with a trailing newline.
 */
function splitLinesForDiff(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  if (normalized.length === 0) {
    return { lines: [], hasTrailingNewline: true };
  }
  const hasTrailingNewline = normalized.endsWith('\n');
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: body.split('\n'),
    hasTrailingNewline
  };
}

/**
 * Myers O(ND) shortest edit script between two string arrays.
 * Returns edit operations: { type: 'equal' | 'delete' | 'insert', line, oldIdx, newIdx }.
 */
function computeMyersOps(a, b, oldOffset, newOffset) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) {
    return b.map((line, j) => ({ type: 'insert', line, oldIdx: oldOffset, newIdx: newOffset + j }));
  }
  if (m === 0) {
    return a.map((line, i) => ({ type: 'delete', line, oldIdx: oldOffset + i, newIdx: newOffset }));
  }

  const max = n + m;
  const maxD = Math.min(max, 2500);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d++) {
    // Store only the active diagonal band [-(d+1) .. +(d+1)] to keep memory O(D^2)
    const bandRadius = Math.min(max, d + 1);
    trace.push({
      radius: bandRadius,
      slice: v.slice(offset - bandRadius, offset + bandRadius + 1)
    });
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  // Fallback for extreme completely-divergent giant blocks beyond maxD
  if (foundD === -1) {
    const ops = [];
    for (let i = 0; i < n; i++) ops.push({ type: 'delete', line: a[i], oldIdx: oldOffset + i, newIdx: newOffset });
    for (let j = 0; j < m; j++) ops.push({ type: 'insert', line: b[j], oldIdx: oldOffset + n, newIdx: newOffset + j });
    return ops;
  }

  // Backtrack shortest edit path
  const revOps = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const { radius, slice: prevSlice } = trace[d];
    const getPrev = (diag) => prevSlice[radius + diag];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && getPrev(k - 1) < getPrev(k + 1))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = getPrev(prevK);
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x--;
      y--;
      revOps.push({ type: 'equal', line: a[x], oldIdx: oldOffset + x, newIdx: newOffset + y });
    }
    if (x === prevX) {
      y--;
      revOps.push({ type: 'insert', line: b[y], oldIdx: oldOffset + x, newIdx: newOffset + y });
    } else {
      x--;
      revOps.push({ type: 'delete', line: a[x], oldIdx: oldOffset + x, newIdx: newOffset + y });
    }
  }

  while (x > 0 && y > 0) {
    x--;
    y--;
    revOps.push({ type: 'equal', line: a[x], oldIdx: oldOffset + x, newIdx: newOffset + y });
  }

  revOps.reverse();
  return revOps;
}

/**
 * Generates a standard zero-dependency GNU unified diff between `before` and `after`.
 * Returns an empty string when both texts are identical.
 */
function formatUnifiedDiff(before, after, filename = 'document.md', { contextLines = 3 } = {}) {
  const beforeStr = String(before ?? '');
  const afterStr = String(after ?? '');
  if (beforeStr === afterStr) return '';

  const aInfo = splitLinesForDiff(beforeStr);
  const bInfo = splitLinesForDiff(afterStr);
  const aLines = aInfo.lines;
  const bLines = bInfo.lines;

  // Fast prefix/suffix trimming keeps surgical edits on large documents O(changed lines)
  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', line: aLines[i], oldIdx: i, newIdx: i });
  }
  const midOps = computeMyersOps(
    aLines.slice(prefix, aLines.length - suffix),
    bLines.slice(prefix, bLines.length - suffix),
    prefix,
    prefix
  );
  for (const op of midOps) ops.push(op);
  for (let s = 0; s < suffix; s++) {
    const ai = aLines.length - suffix + s;
    const bi = bLines.length - suffix + s;
    ops.push({ type: 'equal', line: aLines[ai], oldIdx: ai, newIdx: bi });
  }

  // Handle trailing-newline-only difference on last line
  const newlineDiffOnly = ops.every((o) => o.type === 'equal') && aInfo.hasTrailingNewline !== bInfo.hasTrailingNewline;
  if (newlineDiffOnly && ops.length > 0) {
    const last = ops.pop();
    ops.push({ type: 'delete', line: last.line, oldIdx: last.oldIdx, newIdx: last.newIdx });
    ops.push({ type: 'insert', line: last.line, oldIdx: last.oldIdx + 1, newIdx: last.newIdx });
  }

  // Collect change ranges and expand with contextLines, merging overlapping hunks
  const ctx = Math.max(0, Number.isInteger(contextLines) ? contextLines : 3);
  const rawRanges = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === 'equal') {
      idx++;
      continue;
    }
    const start = Math.max(0, idx - ctx);
    let end = idx;
    while (end < ops.length && ops[end].type !== 'equal') end++;
    const hunkEnd = Math.min(ops.length, end + ctx);
    if (rawRanges.length > 0 && start <= rawRanges[rawRanges.length - 1].end) {
      rawRanges[rawRanges.length - 1].end = hunkEnd;
    } else {
      rawRanges.push({ start, end: hunkEnd });
    }
    idx = end;
  }

  if (rawRanges.length === 0) return '';

  const cleanName = String(filename || 'document.md').replace(/\\/g, '/');
  const out = [
    `--- a/${cleanName}`,
    `+++ b/${cleanName}`
  ];

  for (const range of rawRanges) {
    const slice = ops.slice(range.start, range.end);
    let oldCount = 0;
    let newCount = 0;
    let oldStart = null;
    let newStart = null;

    for (const op of slice) {
      if (op.type === 'equal' || op.type === 'delete') {
        if (oldStart === null) oldStart = op.oldIdx + 1;
        oldCount++;
      }
      if (op.type === 'equal' || op.type === 'insert') {
        if (newStart === null) newStart = op.newIdx + 1;
        newCount++;
      }
    }

    if (oldStart === null) {
      oldStart = slice.length > 0 ? slice[0].oldIdx : 0;
    }
    if (newStart === null) {
      newStart = slice.length > 0 ? slice[0].newIdx : 0;
    }

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);

    for (let i = 0; i < slice.length; i++) {
      const op = slice[i];
      if (op.type === 'equal') {
        out.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        out.push(`-${op.line}`);
        if (!aInfo.hasTrailingNewline && op.oldIdx === aLines.length - 1) {
          out.push('\\ No newline at end of file');
        }
      } else {
        out.push(`+${op.line}`);
        if (!bInfo.hasTrailingNewline && op.newIdx === bLines.length - 1) {
          out.push('\\ No newline at end of file');
        }
      }
    }
  }

  return out.join('\n') + '\n';
}

module.exports = { formatUnifiedDiff };
