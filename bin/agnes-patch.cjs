#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const { parseBeatGraph, computeBlastRadius, extractMinimalEditSlice } = require('../src/index.cjs');

const [cmd, file, arg] = process.argv.slice(2);
if (cmd === 'graph' && file) {
  console.log(JSON.stringify(parseBeatGraph(fs.readFileSync(file, 'utf8')), null, 2));
} else if (cmd === 'blast' && file && arg) {
  const g = parseBeatGraph(fs.readFileSync(file, 'utf8'));
  console.log(JSON.stringify(computeBlastRadius(g, arg.split(',')), null, 2));
} else if (cmd === 'slice' && file && arg) {
  const g = parseBeatGraph(fs.readFileSync(file, 'utf8'));
  console.log(JSON.stringify(extractMinimalEditSlice(g, arg), null, 2));
} else {
  console.log('Usage:\n  agnes-patch graph <draft.md>\n  agnes-patch blast <draft.md> <ASSET-01,FACT-02>\n  agnes-patch slice <draft.md> <BEAT-02>');
}
