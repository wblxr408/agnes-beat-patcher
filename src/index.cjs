'use strict';
const {
  DOCUMENT_PROFILES,
  DocumentProfileRegistry,
  getDocumentProfile,
  registerDocumentProfile,
  listDocumentProfiles,
  detectDocumentProfile
} = require('./profiles.cjs');
const { parseBeatGraph, renderBeatGraph, extractAnchors, revHash } = require('./beat-graph.cjs');
const { computeBlastRadius } = require('./blast-radius.cjs');
const { extractMinimalEditSlice, PatchFeedbackTracker } = require('./slice-extractor.cjs');
const { applyBeatPatches, normalizeForPolicyCheck } = require('./patch-engine.cjs');
const { formatUnifiedDiff } = require('./diff.cjs');
const {
  applyPatchesToFile,
  restoreFromBackup,
  createBatchPatchRunner
} = require('./adapters.cjs');

module.exports = {
  // Core Beat AST & Patching (100% backward-compatible exports)
  parseBeatGraph,
  renderBeatGraph,
  extractAnchors,
  revHash,
  computeBlastRadius,
  extractMinimalEditSlice,
  applyBeatPatches,
  normalizeForPolicyCheck,
  // Pluggable Multi-Domain Document Profiles
  DOCUMENT_PROFILES,
  DocumentProfileRegistry,
  getDocumentProfile,
  registerDocumentProfile,
  listDocumentProfiles,
  detectDocumentProfile,
  // Runtime Adaptive Slicing & Unified Diff
  PatchFeedbackTracker,
  formatUnifiedDiff,
  // Production File & Multi-Round Pipeline Adapters
  applyPatchesToFile,
  restoreFromBackup,
  createBatchPatchRunner
};
