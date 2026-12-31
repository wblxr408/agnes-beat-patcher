# agnes-beat-patcher

零三方依赖（纯 Node.js ≥ 20 / 22 内置模块）的多域文档 **可寻址 Beat/Section AST**、**多跳爆炸半径 DAG**、**自适应最小上下文切片器**、**CAS 乐观锁原子补丁引擎** 与 **生产级文件/流水线适配器**。

单段局部改稿实测节省 **75%–88%** 输出重写 Token（基准测试 3,454 字 6 段公众号长文单段改写省 **83.7%**），且保证未修改区域（YAML Frontmatter、缩进、空行、代码围栏、Callout、CRLF、UTF-8 BOM）**字节级 100% 无损保真**。

---

## 目录
- [核心能力与模块总览](#核心能力与模块总览)
- [5 大内置 Document Profiles 与自动检测](#5-大内置-document-profiles-与自动检测)
- [快速开始（API）](#快速开始api)
- [生产级文件与多轮流水线适配器（src/adapters.cjs）](#生产级文件与多轮流水线适配器srcadapterscjs)
- [CLI 完整参考（PowerShell + macOS/Linux zsh）](#cli-完整参考powershell--macoslinux-zsh)
- [跨平台 CI 与 Windows / WSL2 / macOS 工作流](#跨平台-ci-与-windows--wsl2--macos-工作流)
- [三轮 Codex 对抗性加固亮点](#三轮-codex-对抗性加固亮点)
- [A2ABreak v2.0 安全基线映射摘要](#a2abreak-v20-安全基线映射摘要)

---

## 核心能力与模块总览

| 模块 | 核心职责 |
|---|---|
| `src/profiles.cjs` | 5 大内置文档 Profile + `DocumentProfileRegistry` 可插拔注册表 + `auto` 确定性信号评分与 H1–H4 标题结构检测 |
| `src/beat-graph.cjs` | 精确字符偏移（`nodeStart/End`、`headingStart/End`、`contentStart/End`）AST、CommonMark 代码围栏/行内代码隔离、每节点 16 位 SHA-256 `nodeRev`、双向 `reverseDeps` 索引、字节级无损外科拼接 `renderBeatGraph` |
| `src/blast-radius.cjs` | 确定性无环多跳 BFS 爆炸半径分析（支持 `demoToAssets` 与通用 `relationMap`，含 `directed` 单向模式与图文/标题一致性联动） |
| `src/slice-extractor.cjs` | O(N) 缓存最小编辑切片 `extractMinimalEditSlice` + `PatchFeedbackTracker` 运行时自适应邻句桥（失败 1→2→3 句扩展 + 拒绝指引，成功平滑收缩回 1 句） |
| `src/patch-engine.cjs` | 全批次原子事务 `applyBeatPatches`：强制非空 CAS 锁、人工锁与 PRD 审批子树锁、NFKC+不可见字符规范化策略校验、结构边界防注入、补丁后不变式校验与自动 Profile 漂移原子回滚 |
| `src/diff.cjs` | 零依赖 Myers O(ND) 最短编辑脚本 + GNU Unified Diff（`formatUnifiedDiff`），支持多 hunk 合并与精确 `\ No newline at end of file` 追踪 |
| `src/adapters.cjs` | 生产级文件适配器 `applyPatchesToFile`（BOM/CRLF 保真、原子写盘、Windows `EPERM`/`EBUSY` 重试、不可变时间戳 `.bak`）、`restoreFromBackup`（SHA-256 验真恢复）与 `createBatchPatchRunner`（多轮 Agent 自适应改稿闭环） |
| `bin/agnes-patch.cjs` | 零依赖跨平台 CLI（纯 LF shebang），支持 `profiles / graph / blast / slice / apply`、stdin `-` 管道与确定性退出码 `0/1/2/3/4` |

---

## 5 大内置 Document Profiles 与自动检测

调用 `parseBeatGraph(md)` 或 `applyBeatPatches(md, patches)` 时默认 `profile: 'auto'`，自动扫描非代码围栏正文并识别 H1–H4 层级结构（`flat` / `h2` / `h3` / `mixed-tree` / `wechat-h3`）：

| Profile ID | 适用文档 | 节点 ID 前缀 | 默认锚点命名空间 | 专属护栏与锁策略 |
|---|---|---|---|---|
| `wechat-draft` | 微信公众号草稿（候选标题 / 封面文案 / 正文 H3 / 自检） | `BEAT-xx`（另含 `TITLE-xx`、`COVER`、`SELF-CHECK`） | `FACT`, `DEMO`, `ASSET`, `GAP` | 禁用夸大词（`颠覆性突破` / `全面领先` / `行业第一` / `只需一句话直出`）；`ASSET` / `FACT-01..02` 触发标题与封面联动 |
| `generic-markdown` | 任意中英文 Markdown（技术博客、README、Wiki、白皮书） | `SEC-xx`（单 H1 自动映射为 `TITLE-01`） | `FACT`, `DEMO`, `ASSET`, `GAP`, `REF`, `FIG`, `TBL` | 自动检测 H1–H4 树与 `parentSectionId`；默认无文案禁词，保持字节级外科拼接 |
| `prd-spec` | 产品需求文档（PRD）与工程 RFC | `SEC-xx` | `REQ`, `API`, `RISK`, `KPI`, `GAP`, `FACT` | **已批准 Acceptance / SLA 章节自动锁定并向嵌套 H3/H4 子树传播**（支持 `[APPROVED]`/`[LOCKED]`/`[FROZEN]`/`已批准`/`已冻结` 等）；模糊词（`待定`/`TBD`/`大概`/`尽快`）默认告警、`strictWarnings: true` 拒绝 |
| `xiaohongshu-post` | 小红书图文短笔记 | `SEC-xx`（含 `TITLE-xx`、`COVER`、`TAGS`） | `HOOK`, `IMG`, `TAG`, `FACT`, `GAP` | 广告法绝对词禁用（`全网最低` / `100%有效` / `第一品牌`）；移动端节奏护栏（标题建议 ≤24 字、单段警告 >160 字、硬上限 >320 字拒绝）；末尾 `#标签` 块自动剥离为 `TAGS` |
| `feishu-doc` | 飞书 SOP、会议纪要、周报 | `SEC-xx` | `DEC`, `OWNER`, `ACTION`, `FACT`, `GAP` | 完整保护 `> [!IMPORTANT]` 与 `:::callout ... :::` 块（块内标题不拆分节点，未闭合块拒绝）及 `- [ ]` / `- [x]` 任务清单 |

扩展自定义 Profile（无需改动核心引擎）：

```js
const { registerDocumentProfile, parseBeatGraph } = require('agnes-beat-patcher');

registerDocumentProfile({
  id: 'incident-postmortem',
  name: 'Incident Postmortem',
  anchorPrefixes: ['INC', 'ROOT', 'MIT', 'FACT'],
  bannedPhrases: ['人为低级失误'],
  detect: (md) => (/\[INC-\d+\]/.test(md) ? 20 : 0)
});

const graph = parseBeatGraph(markdown, { profile: 'auto' });
```

### 嵌套审批锁传播与 Profile 漂移防绕过

- **嵌套子树锁继承**：在 `prd-spec` 中，当 `## Acceptance Criteria & SLA [APPROVED]` 被自动锁定时，其下所有嵌套 `###` / `####` 子节自动继承 `humanLocked: true` 与 `autoLocked: true`，而后续同级解锁章节（如 `## Appendix`）保持可编辑。
- **独立已批准 H1 保护**：若整篇文档仅有一个已批准 H1（如 `# Service SLA & Acceptance Criteria [APPROVED]`），引擎不会将其降级为未锁定的 `TITLE-01`，而是将其及正文作为受锁 `section` 完整保护。
- **自动漂移原子回滚**：在 `profile: 'auto'` 下，每次补丁提交后都会用 `detectDocumentProfile(nextMarkdown)` 复检：
  - 若漂移导致任意锁定节点失锁或身份失效，原子回滚并返回 `PROFILE_DRIFT_LOCK_BYPASS`；
  - **即使文档没有任何锁定节点**，若漂移改变了节点 ID、类型、锁态或 `docRev`，也会原子回滚并返回 `PROFILE_DRIFT_DETECTED`；
  - 诊断结果同时携带 `attemptedNodeIds` 与 `affectedLockedNodeIds`，且 `PatchFeedbackTracker` 只将失败指引归因于尝试修改的目标节点，绝不污染未碰触的锁定节点。

---

## 快速开始（API）

```js
const {
  parseBeatGraph,
  computeBlastRadius,
  extractMinimalEditSlice,
  applyBeatPatches,
  PatchFeedbackTracker,
  formatUnifiedDiff
} = require('./src/index.cjs');

// 1. 解析文档 AST（自动识别 5 大 Profile 与 H1-H4 结构）
const graph = parseBeatGraph(markdown, { lockedNodeIds: ['TITLE-01'] });

// 2. 多跳 BFS 爆炸半径分析（支持任意锚点命名空间）
const blast = computeBlastRadius(graph, ['REQ-01'], {
  relationMap: { 'REQ-01': ['API-02'], 'API-02': ['KPI-01'] }
});

// 3. 结合 PatchFeedbackTracker 抽取自适应最小切片
const tracker = new PatchFeedbackTracker();
const slice = extractMinimalEditSlice(graph, 'SEC-01', {
  editInstruction: '明确重试 TTL 为 24 小时',
  feedbackTracker: tracker
});

// 4. CAS 原子补丁 + Myers 统一 Diff
const res = applyBeatPatches(markdown, [{
  nodeId: slice.nodeId,
  expectedNodeRev: slice.expectedNodeRev,
  newContent: 'Clients send a UUIDv4 Idempotency-Key valid for 24h [REQ-01][API-02].'
}], { lockedNodeIds: ['TITLE-01'], feedbackTracker: tracker });

if (res.ok) {
  console.log(formatUnifiedDiff(markdown, res.markdown, 'checkout-prd.md'));
}
```

---

## 生产级文件与多轮流水线适配器（`src/adapters.cjs`）

均通过 `src/index.cjs` 导出，零第三方依赖：

### 1. `applyPatchesToFile({ filePath, patches, options, dryRun, backupDir })`

- 原样读取磁盘原始字节（完整保留 **UTF-8 BOM** 与 **CRLF/LF**）；
- 执行 `applyBeatPatches(raw, patches, options)` 并用 `formatUnifiedDiff` 生成 GNU 统一 Diff；
- 仅在 `!dryRun && res.ok` 时：
  1. 若传入 `backupDir`，先通过原子 temp-fsync-rename 写入不可变时间戳快照 `<name>.<UTC时间戳>.<sha8>.<nonce>.bak` 并复核 SHA-256；
  2. 再以同目录原子 temp-fsync-rename 替换目标文件（内置 Windows 瞬态 `EPERM`/`EBUSY` 指数退避重试，异常时自动清理临时文件）；
- `dryRun: true` 或任一 CAS/锁/策略拒绝时，**原文件零修改且 `backupDir` 零污染**；
- 返回 `{ ...res, filePath, diff, written: !dryRun && res.ok, dryRun, backupPath, beforeSha256, afterSha256 }`。

### 2. `restoreFromBackup({ backupPath, targetPath, expectedSha256 })`

- 校验备份文件存在（不存在抛 `BACKUP_NOT_FOUND`，可选 `expectedSha256` 不匹配抛 `BACKUP_CHECKSUM_MISMATCH`）；
- 以原子 temp-rename 恢复 `targetPath` 并读回验证 SHA-256 与字节长度完全一致，且保留原 `.bak` 文件不可变。

### 3. `createBatchPatchRunner({ profile = 'auto', feedbackTracker, lockedNodeIds, ... })`

高阶多轮 Agent 改稿闭环适配器：跨多轮迭代持久维护同一个 `PatchFeedbackTracker`，失败时自动基于最新文档版本生成可直接喂回模型的最小重试切片 `retrySlices`（带最新 `expectedNodeRev`、动态扩展的 2–3 句邻句桥与拒收修复指引），同时将 `HUMAN_LOCKED` 节点隔离到 `blockedNodes` 避免 Agent 反复碰撞锁定章节。

```js
const {
  applyPatchesToFile,
  restoreFromBackup,
  createBatchPatchRunner
} = require('./src/index.cjs');

// 单次文件安全写入 + 备份 + 必要时按 SHA-256 恢复
const fileRes = applyPatchesToFile({
  filePath: './docs/checkout-prd.md',
  patches,
  options: { profile: 'auto', strictWarnings: true },
  dryRun: false,
  backupDir: './.patch-backups'
});
if (fileRes.backupPath && needRollback) {
  restoreFromBackup({
    backupPath: fileRes.backupPath,
    targetPath: './docs/checkout-prd.md',
    expectedSha256: fileRes.beforeSha256
  });
}

// 多轮 Agent 自适应改稿流水线
const runner = createBatchPatchRunner({ profile: 'auto', lockedNodeIds: ['TITLE-01'] });
const r1 = runner.runFileRound({
  filePath: './docs/draft.md',
  patches: agentRound1Patches,
  backupDir: './.patch-backups',
  editInstructions: { 'BEAT-02': '补充单次耗时 82 秒并移除夸大词' }
});
if (!r1.ok) {
  // 直接将 r1.retrySlices[i].slicePrompt 喂给下一轮改写 Agent；
  // r1.blockedNodes 中记录不可重试的 HUMAN_LOCKED / NODE_NOT_FOUND
}
```

Runner 还提供：`runRound(markdown, patches, opts)`、`extractSlice(mdOrGraph, nodeId, opts)`、`planBlastSlices(markdown, changedRefs, opts)`、`getFeedbackTracker()`、`getTrackerSnapshot()`、`getHistory()`、`reset()`。

---

## CLI 完整参考（PowerShell + macOS/Linux zsh）

### 子命令一览

```text
agnes-patch profiles [--json]
agnes-patch graph <draft.md|-> [--profile <id|auto>] [--lock ID1,ID2] [--json]
agnes-patch blast <draft.md|-> <REF1,REF2> [--profile <id|auto>] [--relations <map.json>] [--directed] [--json]
agnes-patch slice <draft.md|-> <NODE_ID> [--profile <id|auto>] [--instruction <text>] [--bridge <N>] [--json]
agnes-patch apply <draft.md|-> --patches <patches.json|-> [--dry-run] [--diff] [--write] [--out <file>]
                  [--profile auto|wechat-draft|generic-markdown|prd-spec|xiaohongshu-post|feishu-doc]
                  [--lock ID1,ID2] [--strict-warnings] [--strict-rhythm] [--json]
```

### 退出码契约（供 CI 与 Agent 编排器确定性分支）

| 退出码 | 含义 |
|---|---|
| `0` | 成功（`dry-run` / `preview` / `--write` / `--out`） |
| `1` | I/O 错误（文件读取或写入失败） |
| `2` | 用法错误（非法参数、未知 Profile、非法 JSON、值参数缺失或误传选项如 `--lock --dry-run`、空 `--out ""`、同时用 `-` 读文档与补丁） |
| `3` | CAS 乐观锁冲突（`CAS_CONFLICT` / `CAS_MISSING_REV`） |
| `4` | 锁 / 策略 / 结构 / 漂移校验拒收（`HUMAN_LOCKED`、`DELTA_FORBIDDEN_PHRASE`、`POLICY_AMBIGUITY_REJECTED`、`DELTA_RHYTHM_VIOLATION`、`STRUCTURAL_BOUNDARY_VIOLATION`、`PROFILE_DRIFT_*`、`DUPLICATE_EXPLICIT_ID`） |

### Windows PowerShell 5.1 / 7+ 示例

```powershell
# 查看内置 Profile
node .\bin\agnes-patch.cjs profiles

# 解析文档 AST 并输出 JSON
node .\bin\agnes-patch.cjs graph .\draft.md --profile auto --json

# 多跳爆炸半径分析
node .\bin\agnes-patch.cjs blast .\prd.md REQ-01 --relations .\relations.json --json

# 抽取单段最小编辑切片（指定 2 句邻句桥）
node .\bin\agnes-patch.cjs slice .\draft.md BEAT-02 --bridge 2 --instruction "补充实测耗时"

# Dry-run 预览 Myers Unified Diff（绝不落盘）
node .\bin\agnes-patch.cjs apply .\draft.md --patches .\patches.json --dry-run --diff

# 通过 stdin "-" 传入补丁 JSON 并写入独立输出文件
'[{"nodeId":"SEC-01","expectedNodeRev":"<rev>","newContent":"Updated [FACT-01]."}]' |
  node .\bin\agnes-patch.cjs apply .\draft.md --patches - --out .\draft.patched.md --write --diff --json
```

### macOS / Linux（zsh / bash）示例

```zsh
# 直接通过纯 LF shebang 执行（或使用 npx agnes-patch）
./bin/agnes-patch.cjs profiles --json
./bin/agnes-patch.cjs graph ./draft.md --lock TITLE-01

# 从 stdin 管道读入补丁 JSON 做 dry-run + unified diff
cat ./patches.json | ./bin/agnes-patch.cjs apply ./draft.md --patches - --dry-run --diff

# 从 stdin 管道读入文档并在严格 PRD 模式下校验
cat ./checkout-prd.md | ./bin/agnes-patch.cjs apply - --patches ./patches.json --strict-warnings --dry-run --json

# 原地写回（先 dry-run 核对 diff 后再 --write）
./bin/agnes-patch.cjs apply ./draft.md --patches ./patches.json --write --diff
```

### 确定性工具清单（`atr-manifest.json`）

`atr-manifest.json` 暴露全部 5 个确定性零 Token CLI 工具供外部编排器发现与调度：`patch.parse_graph`、`patch.blast_radius`、`patch.extract_slice`、`patch.apply`、`patch.profiles`。

---

## 跨平台 CI 与 Windows / WSL2 / macOS 工作流

### 仓库卫生约定
- `.gitattributes`：对全部代码、脚本、文档、JSON、YAML 及 `bin/*` 强制 `eol=lf`，防止 Windows 签出时将 `bin/agnes-patch.cjs` 的 `#!/usr/bin/env node` 转为 CRLF 导致 macOS/Linux 报 `env: node\r: No such file or directory`。
- `.editorconfig`：统一 UTF-8、LF、2 空格缩进与尾行换行。
- `.nvmrc`：固定推荐版本 `22`（`engines.node >= 20.0.0`）。
- `package.json`：`"test": "node --test"`（原生跨平台测试发现，避免 `tests/*.test.cjs` 在 Windows cmd/PowerShell 与 POSIX shell 间的通配符展开差异）。

### 3-OS × 2-Node CI 矩阵（`.github/workflows/ci.yml`）
每次 push / PR 自动在 `ubuntu-latest`、`macos-latest`、`windows-latest` × Node `20` & `22`（共 6 个矩阵环境）执行：
1. `bin/agnes-patch.cjs` 纯 LF shebang 字节级校验（零 `\r`）；
2. `npm test`（全部 39 项单元、CLI、适配器和对抗性回归测试）；
3. `npm run bench`（性能与 Token 节省基准）；
4. `node bin/agnes-patch.cjs --help`（全平台）及 `./bin/agnes-patch.cjs --help`（macOS / Linux 直接可执行校验）。

### Windows + WSL2 + macOS 协同建议
- **Windows 原生开发**：在 PowerShell 运行 `npm test` / `npm run bench`；文件落盘通过 `applyPatchesToFile` 自动处理杀毒/索引软件引发的瞬态 `EPERM`/`EBUSY` 重命名锁，同时保留目标 Markdown 原有 CRLF/BOM。
- **WSL2 / macOS 联调**：提交前确认 `git ls-files --stage bin/agnes-patch.cjs` 权限位为 `100755`（必要时由维护者执行 `git update-index --chmod=+x bin/agnes-patch.cjs`），在 WSL2 或 macOS 终端直接跑 `./bin/agnes-patch.cjs --help` 与 `npm test` 验证 POSIX 行为一致。

---

## 三轮 Codex 对抗性加固亮点

| 轮次 | 测试套件 | 关键加固项 |
|---|---|---|
| **Round 1** | `tests/r1-fixes.test.cjs`（7 项） | P0 字节级无损外科拼接（保真 Frontmatter/CRLF/缩进/列表）；P0 阻止 H2/H3 标题注入、未闭合围栏与标题换行；P1 重复显式 ID 行号报错、无冲突编号、强制非空 CAS 锁、CommonMark 围栏/行内代码剥离、NFKC+零宽字符禁用词防绕过、无序依赖双向 BFS、O(N) 缓存切片 |
| **Round 2** | `tests/r2-adaptive-ux.test.cjs` + `tests/r2-codex-fixes.test.cjs`（16 项） | 5 大 Profile + `PatchFeedbackTracker` + Myers Diff + CLI 升级；P1 修复 CLI 选项值吞并（`--lock --dry-run --write` I/O 前返回退出码 2）、`PROFILE_DRIFT_LOCK_BYPASS` 漂移回滚、嵌套 H3/H4 审批锁继承与独立已批准 H1 保护、共享标题不劫持小红书广告法校验、UTF-8 BOM 排除出可编辑区间；P2 修复 EOF 换行符 diff 标记与 2,000 条拒绝 O(N) 分组 |
| **Round 3** | `tests/r3-hardening.test.cjs`（5 项） | P1 单个 `#release` 标签降权绝不劫持 PRD 审批锁；P1 无锁文档同样执行自动 Profile 漂移验证（`PROFILE_DRIFT_DETECTED`）；P1 CLI 空 `--out ""` / `--out=""` I/O 前退出码 2 拒绝（仅允许 `--instruction=""`）；P1 文档级拒绝 O(1) 预聚合（1,000×1,000 扇出 < 50ms）；P2 漂移回滚精确归因于尝试修改节点 `attemptedNodeIds` 并保留 `affectedLockedNodeIds` |

---

## A2ABreak v2.0 安全基线映射摘要

本仓按 **A2ABreak v2.0（18 项）** 安全基线对齐单仓可落地控制点（详细 18 项评估表与结构性不适用边界见 [ARCHITECTURE.md](ARCHITECTURE.md)）：
- **A2AB-03（上下文最小切片投影）**：`extractMinimalEditSlice` 仅投影目标段落、自适应邻句桥与绑定事实。
- **A2AB-05（产物分块校验与断流恢复）**：每节点 SHA-256 `nodeRev`、整篇 `docRev`、原子 `.bak` 快照与 `restoreFromBackup` SHA-256 恢复验真。
- **A2AB-06（并发状态版本与审批绑定）**：强制非空 CAS `expectedNodeRev`、人工锁、PRD 审批子树自动锁及 `PROFILE_DRIFT_LOCK_BYPASS` 回滚。
- **A2AB-10（环路检测与有界预算）**：无环 BFS 爆炸半径、`PatchFeedbackTracker` 有界桥接窗口（1–3 句）与有界指引条数（默认 5 条）。
- **A2AB-12（控制面/数据面隔离与 IFC）**：正文禁注入结构标题/未闭合围栏/Frontmatter、NFKC+零宽字符规范化、`PROFILE_DRIFT_DETECTED` 防暗度陈仓切 Profile。
- **A2AB-15（工具供应链与混淆代理防护）**：零 npm 外部依赖、确定性 `atr-manifest.json`、CLI 参数在 I/O 前严格校验。
- **A2AB-18（因果审计、防篡改溯源与联合恢复）**：原子事务回滚、`attemptedNodeIds` / `affectedLockedNodeIds` 诊断归因、Myers Unified Diff 与 SHA-256 备份恢复。

---

## 本地运行与测试

```bash
npm test
npm run bench
```
