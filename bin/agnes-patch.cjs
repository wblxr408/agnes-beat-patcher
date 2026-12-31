#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  parseBeatGraph,
  computeBlastRadius,
  extractMinimalEditSlice,
  applyBeatPatches,
  listDocumentProfiles,
  getDocumentProfile,
  formatUnifiedDiff
} = require('../src/index.cjs');

const EXIT = {
  OK: 0,
  IO_ERROR: 1,
  USAGE_ERROR: 2,
  CAS_CONFLICT: 3,
  POLICY_OR_LOCK_REJECTED: 4
};

const CAS_REJECTION_CODES = new Set(['CAS_CONFLICT', 'CAS_MISSING_REV']);
const OPTION_LIKE_TOKEN_RE = /^--?[A-Za-z]/;

const USAGE_TEXT = [
  'Usage:',
  '  agnes-patch profiles [--json]',
  '  agnes-patch graph <draft.md|-> [--profile <id|auto>] [--lock ID1,ID2] [--json]',
  '  agnes-patch blast <draft.md|-> <REF1,REF2> [--profile <id|auto>] [--relations <map.json>] [--directed] [--json]',
  '  agnes-patch slice <draft.md|-> <NODE_ID> [--profile <id|auto>] [--instruction <text>] [--bridge <N>] [--json]',
  '  agnes-patch apply <draft.md|-> --patches <patches.json|-> [--dry-run] [--diff] [--write] [--out <file>]',
  '                    [--profile auto|wechat-draft|generic-markdown|prd-spec|xiaohongshu-post|feishu-doc]',
  '                    [--lock ID1,ID2] [--strict-warnings] [--strict-rhythm] [--json]',
  '',
  'Exit codes:',
  '  0  Success',
  '  1  I/O error (file read/write failure)',
  '  2  Usage / invalid arguments / invalid JSON / unknown profile',
  '  3  CAS optimistic-lock conflict (CAS_CONFLICT / CAS_MISSING_REV)',
  '  4  Lock / policy / structural / validation rejection'
].join('\n');

class CliError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseArgs(argv, { valueFlags = new Set(), boolFlags = new Set() } = {}) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      for (let j = i + 1; j < argv.length; j++) positionals.push(argv[j]);
      break;
    }
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--') && token.length > 2) {
      const eqIdx = token.indexOf('=');
      let name;
      let inlineVal = null;
      if (eqIdx !== -1) {
        name = token.slice(2, eqIdx);
        inlineVal = token.slice(eqIdx + 1);
      } else {
        name = token.slice(2);
      }

      if (boolFlags.has(name)) {
        if (inlineVal !== null) {
          throw new CliError(`Flag "--${name}" does not take a value`, EXIT.USAGE_ERROR);
        }
        flags[name] = true;
        continue;
      }

      if (valueFlags.has(name)) {
        let val = inlineVal;
        if (val === null) {
          if (i + 1 >= argv.length) {
            throw new CliError(`Missing value for "--${name}"`, EXIT.USAGE_ERROR);
          }
          const nextToken = argv[i + 1];
          if (nextToken === '--' || OPTION_LIKE_TOKEN_RE.test(nextToken)) {
            throw new CliError(`Missing value for "--${name}" (got option "${nextToken}")`, EXIT.USAGE_ERROR);
          }
          val = argv[++i];
        }
        const allowEmpty = name === 'instruction' && inlineVal !== null;
        if (val === '' && !allowEmpty) {
          throw new CliError(`Missing value for "--${name}"`, EXIT.USAGE_ERROR);
        }
        if (name !== 'instruction' && val.trim() === '') {
          throw new CliError(`Missing value for "--${name}"`, EXIT.USAGE_ERROR);
        }
        if (name === 'lock') {
          if (!flags.lock) flags.lock = [];
          flags.lock.push(val);
        } else {
          flags[name] = val;
        }
        continue;
      }

      throw new CliError(`Unknown flag "--${name}"`, EXIT.USAGE_ERROR);
    }

    if (token.startsWith('-') && token.length > 1) {
      throw new CliError(`Unknown option "${token}"`, EXIT.USAGE_ERROR);
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

function parseLockIds(lockFlagValues) {
  if (!lockFlagValues) return [];
  const rawList = Array.isArray(lockFlagValues) ? lockFlagValues : [lockFlagValues];
  const out = [];
  const seen = new Set();
  for (const entry of rawList) {
    for (const part of String(entry).split(',')) {
      const id = part.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

function validateProfileOption(profileOpt) {
  if (!profileOpt || profileOpt === 'auto') return 'auto';
  try {
    getDocumentProfile(profileOpt);
    return profileOpt;
  } catch (err) {
    throw new CliError(err.message, EXIT.USAGE_ERROR);
  }
}

function readInputSource(target, label) {
  try {
    if (target === '-') {
      return fs.readFileSync(0, 'utf8');
    }
    return fs.readFileSync(target, 'utf8');
  } catch (err) {
    throw new CliError(`Failed to read ${label} "${target}": ${err.message}`, EXIT.IO_ERROR);
  }
}

function writeOutputFile(filePath, content) {
  try {
    fs.writeFileSync(filePath, content, 'utf8');
  } catch (err) {
    throw new CliError(`Failed to write "${filePath}": ${err.message}`, EXIT.IO_ERROR);
  }
}

function classifyRejectionExitCode(rejected) {
  if (!Array.isArray(rejected) || rejected.length === 0) {
    return EXIT.POLICY_OR_LOCK_REJECTED;
  }
  const hasNonCas = rejected.some((r) => !r || !CAS_REJECTION_CODES.has(r.code));
  if (hasNonCas) return EXIT.POLICY_OR_LOCK_REJECTED;
  return EXIT.CAS_CONFLICT;
}

function truncatePreview(text, maxLen = 48) {
  const oneLine = String(text || '').replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function cmdProfiles(argv) {
  const { positionals, flags } = parseArgs(argv, {
    boolFlags: new Set(['json'])
  });
  if (flags.help) {
    console.log(USAGE_TEXT);
    return EXIT.OK;
  }
  if (positionals.length > 0) {
    throw new CliError(`Unexpected positional argument "${positionals[0]}" for "profiles"`, EXIT.USAGE_ERROR);
  }

  const profiles = listDocumentProfiles().map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    parserMode: p.parserMode,
    nodeIdPrefix: p.nodeIdPrefix,
    anchorPrefixes: p.anchorPrefixes,
    bannedPhrases: p.bannedPhrases,
    warningPhrases: p.warningPhrases,
    autoLockApprovedSections: p.autoLockApprovedSections,
    rhythm: p.rhythm
  }));

  if (flags.json) {
    console.log(JSON.stringify({ profiles }, null, 2));
    return EXIT.OK;
  }

  console.log(`Registered document profiles (${profiles.length}):`);
  for (const p of profiles) {
    const anchors = p.anchorPrefixes.join('|');
    const extras = [];
    if (p.bannedPhrases.length) extras.push(`bans=${p.bannedPhrases.length}`);
    if (p.warningPhrases.length) extras.push(`warnings=${p.warningPhrases.length}`);
    if (p.autoLockApprovedSections) extras.push('auto-lock=approved');
    if (p.rhythm) extras.push('mobile-rhythm');
    const meta = extras.length ? ` [${extras.join(', ')}]` : '';
    console.log(`  - ${p.id.padEnd(18)} anchors=${anchors}${meta}`);
    console.log(`    ${p.description}`);
  }
  return EXIT.OK;
}

function cmdGraph(argv) {
  const { positionals, flags } = parseArgs(argv, {
    valueFlags: new Set(['profile', 'lock']),
    boolFlags: new Set(['json'])
  });
  if (flags.help) {
    console.log(USAGE_TEXT);
    return EXIT.OK;
  }
  if (positionals.length !== 1) {
    throw new CliError('Usage: agnes-patch graph <draft.md|-> [--profile <id|auto>] [--lock ID1,ID2] [--json]', EXIT.USAGE_ERROR);
  }

  const profile = validateProfileOption(flags.profile);
  const lockedNodeIds = parseLockIds(flags.lock);
  const md = readInputSource(positionals[0], 'document');

  let graph;
  try {
    graph = parseBeatGraph(md, { profile, lockedNodeIds });
  } catch (err) {
    if (err && err.code === 'DUPLICATE_EXPLICIT_ID') {
      if (flags.json) {
        console.log(JSON.stringify({ ok: false, code: err.code, nodeId: err.nodeId, lines: err.lines, detail: err.message }, null, 2));
      } else {
        console.error(`[ERROR] ${err.message}`);
      }
      return EXIT.POLICY_OR_LOCK_REJECTED;
    }
    throw err;
  }

  if (flags.json) {
    console.log(JSON.stringify(graph, null, 2));
    return EXIT.OK;
  }

  const hs = graph.headingStructure || {};
  console.log(`Document Graph: ${positionals[0] === '-' ? '<stdin>' : positionals[0]}`);
  console.log(`  profile=${graph.profileId}  structure=${hs.mode || 'default'}  docRev=${graph.docRev}  nodes=${graph.nodes.length}`);
  for (const n of graph.nodes) {
    const lockTag = n.humanLocked ? ' [LOCKED]' : '';
    const anchors = n.anchors.all.length ? ` anchors=[${n.anchors.all.join(',')}]` : '';
    const label = n.heading ? truncatePreview(n.heading, 40) : truncatePreview(n.content, 40);
    console.log(`  - ${n.nodeId.padEnd(10)} ${n.kind.padEnd(10)} rev=${n.nodeRev}${lockTag}${anchors}  ${label}`);
  }
  return EXIT.OK;
}

function cmdBlast(argv) {
  const { positionals, flags } = parseArgs(argv, {
    valueFlags: new Set(['profile', 'lock', 'relations']),
    boolFlags: new Set(['json', 'directed'])
  });
  if (flags.help) {
    console.log(USAGE_TEXT);
    return EXIT.OK;
  }
  if (positionals.length !== 2) {
    throw new CliError('Usage: agnes-patch blast <draft.md|-> <REF1,REF2> [--profile <id|auto>] [--relations <map.json>] [--json]', EXIT.USAGE_ERROR);
  }

  const profile = validateProfileOption(flags.profile);
  const lockedNodeIds = parseLockIds(flags.lock);
  const md = readInputSource(positionals[0], 'document');
  const refs = positionals[1].split(',').map((s) => s.trim()).filter(Boolean);
  if (refs.length === 0) {
    throw new CliError('At least one changed anchor reference must be provided', EXIT.USAGE_ERROR);
  }

  let relationMap = {};
  if (flags.relations) {
    const relRaw = readInputSource(flags.relations, 'relations file');
    try {
      const parsed = JSON.parse(relRaw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('relations JSON must be an object mapping anchor IDs to arrays of anchor IDs');
      }
      relationMap = parsed;
    } catch (err) {
      throw new CliError(`Invalid relations JSON: ${err.message}`, EXIT.USAGE_ERROR);
    }
  }

  const graph = parseBeatGraph(md, { profile, lockedNodeIds });
  const blast = computeBlastRadius(graph, refs, {
    relationMap,
    directed: Boolean(flags.directed)
  });

  if (flags.json) {
    console.log(JSON.stringify(blast, null, 2));
    return EXIT.OK;
  }

  console.log(`Blast Radius (profile=${graph.profileId}): changed=[${blast.changedRefs.join(', ')}]`);
  console.log(`  impacted=${blast.impactedCount}  preserved=${blast.preservedCount}  re-review-reduction=${blast.reReviewReductionPct}%`);
  for (const n of blast.impactedNodes) {
    const lockTag = n.humanLocked ? ' [LOCKED]' : '';
    console.log(`  ! ${n.nodeId.padEnd(10)} (${n.kind})${lockTag} triggers=[${n.triggers.join(', ')}]`);
  }
  return EXIT.OK;
}

function cmdSlice(argv) {
  const { positionals, flags } = parseArgs(argv, {
    valueFlags: new Set(['profile', 'lock', 'instruction', 'bridge']),
    boolFlags: new Set(['json'])
  });
  if (flags.help) {
    console.log(USAGE_TEXT);
    return EXIT.OK;
  }
  if (positionals.length !== 2) {
    throw new CliError('Usage: agnes-patch slice <draft.md|-> <NODE_ID> [--profile <id|auto>] [--instruction <text>] [--bridge <N>] [--json]', EXIT.USAGE_ERROR);
  }

  const profile = validateProfileOption(flags.profile);
  const lockedNodeIds = parseLockIds(flags.lock);
  let bridgeSentences = null;
  if (flags.bridge !== undefined) {
    const parsedBridge = Number(flags.bridge);
    if (!Number.isInteger(parsedBridge) || parsedBridge < 1 || parsedBridge > 10) {
      throw new CliError(`Invalid --bridge value "${flags.bridge}" (expected integer 1..10)`, EXIT.USAGE_ERROR);
    }
    bridgeSentences = parsedBridge;
  }

  const md = readInputSource(positionals[0], 'document');
  const graph = parseBeatGraph(md, { profile, lockedNodeIds });
  const targetNodeId = positionals[1];
  if (!graph.nodeMap[targetNodeId]) {
    const msg = `Target node "${targetNodeId}" not found in document (available: ${graph.nodes.map((n) => n.nodeId).join(', ')})`;
    if (flags.json) {
      console.log(JSON.stringify({ ok: false, code: 'NODE_NOT_FOUND', nodeId: targetNodeId, detail: msg }, null, 2));
    } else {
      console.error(`[ERROR] ${msg}`);
    }
    return EXIT.POLICY_OR_LOCK_REJECTED;
  }

  const slice = extractMinimalEditSlice(graph, targetNodeId, {
    editInstruction: flags.instruction || '',
    bridgeSentences
  });

  if (flags.json) {
    console.log(JSON.stringify(slice, null, 2));
    return EXIT.OK;
  }

  console.log(`Edit Slice: ${slice.nodeId} (rev=${slice.expectedNodeRev}, bridge=${slice.bridgeSentences} sentence(s), savings=${slice.metrics.outputRewriteSavingsPct}%)`);
  console.log('');
  console.log(slice.slicePrompt);
  return EXIT.OK;
}

function cmdApply(argv) {
  const { positionals, flags } = parseArgs(argv, {
    valueFlags: new Set(['patches', 'profile', 'lock', 'out']),
    boolFlags: new Set(['dry-run', 'diff', 'write', 'json', 'strict-warnings', 'strict-rhythm'])
  });
  if (flags.help) {
    console.log(USAGE_TEXT);
    return EXIT.OK;
  }
  if (positionals.length !== 1) {
    throw new CliError('Usage: agnes-patch apply <draft.md|-> --patches <patches.json|-> [--dry-run] [--diff] [--write] [--profile ...] [--lock ID1,ID2] [--json]', EXIT.USAGE_ERROR);
  }
  if (!flags.patches) {
    throw new CliError('Missing required flag "--patches <patches.json|->"', EXIT.USAGE_ERROR);
  }

  const draftTarget = positionals[0];
  const patchesTarget = flags.patches;
  const hasOutFlag = Object.prototype.hasOwnProperty.call(flags, 'out');
  if (hasOutFlag && (typeof flags.out !== 'string' || flags.out.trim() === '')) {
    throw new CliError('Flag "--out" requires a non-empty output file path', EXIT.USAGE_ERROR);
  }

  if (draftTarget === '-' && patchesTarget === '-') {
    throw new CliError('Cannot read both <draft.md> and --patches from stdin ("-") simultaneously', EXIT.USAGE_ERROR);
  }
  if (flags.write && !flags['dry-run'] && draftTarget === '-' && !hasOutFlag) {
    throw new CliError('Cannot use --write in-place when document input is stdin ("-"); specify --out <file> or --dry-run', EXIT.USAGE_ERROR);
  }

  const profileOpt = validateProfileOption(flags.profile);
  const cliLocks = parseLockIds(flags.lock);

  const rawMarkdown = readInputSource(draftTarget, 'document');
  const rawPatchesJson = readInputSource(patchesTarget, 'patches file');

  let parsedPayload;
  try {
    parsedPayload = JSON.parse(rawPatchesJson);
  } catch (err) {
    throw new CliError(`Invalid patches JSON: ${err.message}`, EXIT.USAGE_ERROR);
  }

  let patches;
  let payloadLocks = [];
  let payloadProfile = null;
  if (Array.isArray(parsedPayload)) {
    patches = parsedPayload;
  } else if (parsedPayload && typeof parsedPayload === 'object' && Array.isArray(parsedPayload.patches)) {
    patches = parsedPayload.patches;
    if (Array.isArray(parsedPayload.lockedNodeIds)) payloadLocks = parsedPayload.lockedNodeIds;
    if (typeof parsedPayload.profile === 'string') payloadProfile = validateProfileOption(parsedPayload.profile);
  } else {
    throw new CliError('Patches JSON must be an array of patch objects or an object with a "patches" array', EXIT.USAGE_ERROR);
  }

  const effectiveProfile = flags.profile ? profileOpt : (payloadProfile || 'auto');
  const lockedNodeIds = [...new Set([...payloadLocks, ...cliLocks])];

  const result = applyBeatPatches(rawMarkdown, patches, {
    profile: effectiveProfile,
    lockedNodeIds,
    strictWarnings: Boolean(flags['strict-warnings']),
    strictRhythm: Boolean(flags['strict-rhythm'])
  });

  const isDryRun = Boolean(flags['dry-run']);
  const shouldWrite = Boolean(flags.write || hasOutFlag) && !isDryRun;
  const shouldShowDiff = Boolean(flags.diff || isDryRun);
  const diffLabel = draftTarget === '-' ? 'stdin.md' : path.basename(draftTarget);

  if (!result.ok) {
    const exitCode = classifyRejectionExitCode(result.rejected);
    if (flags.json) {
      console.log(JSON.stringify({
        ok: false,
        exitCode,
        mode: isDryRun ? 'dry-run' : (shouldWrite ? 'write' : 'preview'),
        written: false,
        target: draftTarget,
        profileId: result.profileId,
        docRev: result.docRev,
        applied: [],
        rejected: result.rejected,
        warnings: result.warnings || []
      }, null, 2));
    } else {
      console.error(`[REJECTED] Patch transaction rolled back (exit ${exitCode}, profile=${result.profileId || effectiveProfile})`);
      for (const r of result.rejected) {
        const target = r.nodeId ? ` ${r.nodeId}` : '';
        console.error(`  - [${r.code}]${target}: ${r.detail}`);
      }
    }
    return exitCode;
  }

  const unifiedDiff = shouldShowDiff
    ? formatUnifiedDiff(rawMarkdown, result.markdown, diffLabel)
    : undefined;

  let writtenPath = null;
  if (shouldWrite) {
    if (hasOutFlag) {
      if (typeof flags.out !== 'string' || flags.out.trim() === '') {
        throw new CliError('Flag "--out" requires a non-empty output file path', EXIT.USAGE_ERROR);
      }
      writtenPath = flags.out;
    } else {
      writtenPath = draftTarget;
    }
    writeOutputFile(writtenPath, result.markdown);
  }

  const mode = isDryRun ? 'dry-run' : (shouldWrite ? 'write' : 'preview');

  if (flags.json) {
    const jsonOut = {
      ok: true,
      exitCode: EXIT.OK,
      mode,
      written: Boolean(writtenPath),
      ...(writtenPath ? { writtenPath } : {}),
      target: draftTarget,
      profileId: result.profileId,
      beforeDocRev: result.beforeDocRev,
      docRev: result.docRev,
      applied: result.applied,
      rejected: [],
      warnings: result.warnings || []
    };
    if (shouldShowDiff) {
      jsonOut.diff = unifiedDiff;
    }
    console.log(JSON.stringify(jsonOut, null, 2));
    return EXIT.OK;
  }

  const modeTag = isDryRun ? 'DRY-RUN' : (writtenPath ? `WRITTEN -> ${writtenPath}` : 'PREVIEW');
  console.log(`[OK] Applied ${result.applied.length} patch(es) [${modeTag}] (profile=${result.profileId}, rev ${result.beforeDocRev} -> ${result.docRev})`);
  for (const a of result.applied) {
    console.log(`  - ${a.nodeId}: ${a.beforeRev} -> ${a.afterRev}`);
  }
  if (result.warnings && result.warnings.length > 0) {
    for (const w of result.warnings) {
      console.log(`  [WARN] ${w.nodeId} (${w.code}): ${w.detail}`);
    }
  }
  if (shouldShowDiff) {
    if (unifiedDiff) {
      process.stdout.write('\n' + unifiedDiff);
    } else {
      console.log('\n(no textual diff)');
    }
  }
  return EXIT.OK;
}

function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0) {
    console.error(USAGE_TEXT);
    return EXIT.USAGE_ERROR;
  }

  const cmd = args[0];
  const rest = args.slice(1);

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(USAGE_TEXT);
    return EXIT.OK;
  }

  try {
    if (cmd === 'profiles') return cmdProfiles(rest);
    if (cmd === 'graph') return cmdGraph(rest);
    if (cmd === 'blast') return cmdBlast(rest);
    if (cmd === 'slice') return cmdSlice(rest);
    if (cmd === 'apply') return cmdApply(rest);

    throw new CliError(`Unknown subcommand "${cmd}"\n\n${USAGE_TEXT}`, EXIT.USAGE_ERROR);
  } catch (err) {
    if (err instanceof CliError) {
      console.error(`[ERROR] ${err.message}`);
      return err.exitCode;
    }
    console.error(`[ERROR] ${err && err.message ? err.message : String(err)}`);
    return EXIT.IO_ERROR;
  }
}

const code = main(process.argv);
process.exitCode = code;
