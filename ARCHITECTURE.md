# agnes-beat-patcher 架构设计、演进加固与安全基线

## 一、成熟开源方案调研与结构性瓶颈

调研 AI 文本/代码编辑领域的代表方案：**Aider（`whole` / `diff` Search-Replace / `udiff`）**、**OpenAI Canvas**、**LangGraph / CrewAI 写审循环**后，识别出三大结构性瓶颈：

| 维度 | 成熟方案的结构性问题 | `agnes-beat-patcher` 的本质优化 |
|---|---|---|
| **成本（输出 Token 税）** | `whole` 模式改 1 句需重吐整篇 3,000+ 字（输出 Token 单价是输入的 3–5 倍）；多轮写审循环反复全量重传，成本呈二次方膨胀。 | **可寻址 Beat/Section AST + 自适应最小上下文切片器**：仅投送目标节点正文 + 动态邻句桥（默认 1 句，失败自动扩至 2–3 句，成功收缩回 1 句）+ 仅该段绑定事实/红线（3,454 字长文实测输出重写省 **83.7%**）。 |
| **可靠性（匹配漂移与跨段矛盾）** | Search-Replace 在中文散文/重复句式中易触发 `Search Block Not Found` 或歧义命中；`udiff` 依赖全局行号极易偏移；两者均无语义依赖图，改图或改接口后标题/SLA/验收口径残留冲突。 | **稳定节点 ID 寻址 + 精确字节偏移外科拼接 + 通用多跳 BFS 爆炸半径 DAG**：零行号漂移、未改区域字节级 100% 保真；任一锚点变更通过无环 BFS 算出完整影响面，未波及节点标为 `PRESERVED_VERIFIED`。 |
| **并发与治理（粗粒度锁与静默覆盖）** | 整篇串行锁阻塞多 Agent 并行修订；迟到写回或提示注入易覆盖人工锁定标题或已批准 SLA，甚至通过注入内容触发 Profile 漂移绕过审批锁。 | **节点级 SHA-256 CAS 乐观锁 + 嵌套审批子树锁 + Profile 漂移原子回滚 + 生产级原子写盘/备份恢复**：互不冲突段落可并行合入，任何过期版本、锁冲突、边界注入或自动 Profile 漂移均整批原子回滚。 |

---

## 二、总体分层架构

```mermaid
flowchart TB
  CLI["bin/agnes-patch.cjs\n(纯 LF CLI / Exit 0..4 / stdin -)"]
  ADP["src/adapters.cjs\napplyPatchesToFile / restoreFromBackup / createBatchPatchRunner"]
  PE["src/patch-engine.cjs\n原子 CAS 事务 / 策略与节奏校验 / 不变式与漂移回滚"]
  SL["src/slice-extractor.cjs\nO(N) 缓存切片 / PatchFeedbackTracker 自适应桥接"]
  BR["src/blast-radius.cjs\n确定性无环多跳 BFS 爆炸半径"]
  BG["src/beat-graph.cjs\n精确 Span AST / 代码围栏隔离 / 嵌套锁继承 / 外科拼接"]
  PR["src/profiles.cjs\n5 大内置 Profile + DocumentProfileRegistry + auto H1-H4 检测"]
  DF["src/diff.cjs\nMyers O(ND) 最短编辑脚本 / GNU Unified Diff"]

  CLI --> PE
  CLI --> BG
  CLI --> BR
  CLI --> SL
  CLI --> DF
  ADP --> PE
  ADP --> BG
  ADP --> BR
  ADP --> SL
  ADP --> DF
  PE --> BG
  PE --> PR
  PE --> SL
  SL --> BG
  BG --> PR
```

全部核心与适配器均为 **0 第三方依赖**（仅使用 `node:fs`、`node:path`、`node:crypto`），兼容 Node.js 20 LTS 与 Node.js 22 LTS。

---

## 三、核心子系统深度设计

### 1. 多域可插拔 Document Profiles 与 `auto` 检测引擎（`src/profiles.cjs`）

通过 `DocumentProfileRegistry` 统一管理 5 大内置 Profile 与用户自定义扩展：

| Profile | `parserMode` | 标题策略 | 节点前缀 | 默认锚点 | 策略与结构特性 |
|---|---|---|---|---|---|
| `wechat-draft` | `wechat-draft` | `wechat-h3` | `BEAT` | `FACT\|DEMO\|ASSET\|GAP` | 识别 `候选标题 / 封面文案 / 正文 / 自检`；夸大禁词拦截 |
| `generic-markdown` | `sectioned-markdown` | `auto`（H1–H4） | `SEC` | `FACT\|DEMO\|ASSET\|GAP\|REF\|FIG\|TBL` | 自动检测 `flat / h2 / h3 / mixed-tree` 与 `parentSectionId` |
| `prd-spec` | `sectioned-markdown` | `auto`（H1–H4） | `SEC` | `REQ\|API\|RISK\|KPI\|GAP\|FACT` | `Acceptance/SLA` + 审批标记自动锁定及嵌套子树继承；模糊词警告/严格拒绝 |
| `xiaohongshu-post` | `xiaohongshu-post` | `xhs` | `SEC` | `HOOK\|IMG\|TAG\|FACT\|GAP` | 广告法绝对词禁用；移动端节奏护栏（24/160/320）；末尾标签块剥离 `TAGS` |
| `feishu-doc` | `sectioned-markdown` | `auto`（H1–H4） | `SEC` | `DEC\|OWNER\|ACTION\|FACT\|GAP` | 识别并保护 `> [!NOTE..CAUTION]`、`:::callout ... :::` 与任务清单 |

**抗误判信号评分规则（`detectDocumentProfile`）**：
- 在单遍 O(L) 扫描中跳过 YAML Frontmatter、CommonMark 代码围栏（`` ``` `` / `~~~`）与行内代码（按反引号长度精确配对），仅从有效正文提取结构与锚点证据；
- 共享章节名（`## 候选标题` / `## 封面文案`）作为加权证据而非无条件硬覆盖，防止小红书或 PRD 因包含共享标题而失去专属护栏；
- 单个孤立标签行（如技术文档末尾的 `#release`）仅计 2 分弱信号（阈值 ≥ 6），绝不劫持 PRD 或通用 Markdown，而 ≥ 2 个标签、XHS 锚点或 XHS 结构标题仍稳定识别为 `xiaohongshu-post`；
- 当存在竞争信号时按确定性分值与优先级裁决，避免输入顺序或模糊词造成非确定性翻转。

### 2. 精确 Span Beat/Section AST 与外科拼接（`src/beat-graph.cjs`）

- **单遍行扫描与偏移锚定**：`scanLines` 记录每行 `start / end / eol / fullEnd`，每个节点保存不可枚举原始快照 `_orig` 及 `nodeStart / nodeEnd / headingStart / headingEnd / contentStart / contentEnd`。
- **UTF-8 BOM 隔离**：当第 1 行携带 `\uFEFF` 时，所有可编辑区间自动从字节偏移 `1` 起算，保证无标题文档（WeChat / XHS / Generic / 围栏开头）在补丁后原样保留文首 BOM。
- **两遍显式 ID 分配**：第一遍收集全部显式 ID（如 `[BEAT-02]`、`[SEC-09]`）并拒绝重复定义（抛出含行号数组的 `DUPLICATE_EXPLICIT_ID`）；第二遍分配自动编号时跳过所有已占显式 ID，确保无前向/后向冲突。
- **嵌套审批锁传播**：`sectionStack` 维护当前 H1–H4 祖先栈：
  - 若某章节标题命中 `lockableSectionPattern`（Acceptance/SLA）且带审批标记（`[APPROVED]` / `[LOCKED]` / `[FROZEN]` / `[SIGNED-OFF]` / `已批准` / `已冻结` / `已锁定` / `已确认`），标记 `autoLocked = true, humanLocked = true`；
  - 所有层级更深的子节点（H3/H4）自动继承 `parentEntry.autoLocked`，直到遇到同级或更高层级标题弹栈为止；
  - 若文档仅有一个 H1 且该 H1 本身满足审批锁条件（`soleH1IsAutoLocked`），跳过 `treatSingleH1AsTitle`，防止其降级为无正文保护的 `TITLE-01`。
- **字节级无损渲染（`renderBeatGraph`）**：仅对实际修改过的节点按起止偏移排序拼接，未改动的任何字节（YAML Frontmatter、缩进、空行、未识别章节、CRLF、BOM、Callout）零改动原样输出；多行补丁自动继承原文档 `docEol`（`\r\n` 或 `\n`）。

### 3. 通用多跳 BFS 爆炸半径（`src/blast-radius.cjs`）

- 将 `graph.reverseDeps`、旧版双向 `demoToAssets` 与通用 `relationMap` 合并为邻接表；
- 对初始变更集合排序后执行带 `visited` Set 的确定性 BFS（邻居同样按字典序排序），支持任意深度多跳与环路（如 `REQ-01 -> API-02 -> KPI-01`），结果完全顺序无关；
- 支持 `directed: true` 单向传播（避免下游指标变更反向污染上游需求）及 Profile 感知的核心锚点标题/封面联动检查（`HEADER_CONSISTENCY_CHECK`）。

### 4. 运行时自适应切片与 `PatchFeedbackTracker`（`src/slice-extractor.cjs`）

- **O(N) 缓存索引**：利用 `WeakMap` 缓存每个 `graph` 的章节列表、字符总长与句子拆分结果，以及 `writerPacket` 的 `fact_atoms` / `demo_storyboard` 查找表，400 段文档全量切片稳定控制在百毫秒内。
- **自适应闭环控制**：
  - 初始邻句桥 `bridgeSentences = 1`（最小 Token 开销）；
  - 发生 CAS 冲突或策略/结构/漂移拒绝时，桥接窗口按节点独立递增（`1 -> 2 -> 3`，上限 `maxBridgeSentences`），并附加最近 `maxGuidanceItems`（默认 5 条）修复指引到 `slicePrompt`；
  - 节点补丁干净通过后平滑按步长收缩（`3 -> 2 -> 1`）并清空已解决的历史拒绝指引。
- **O(1) 预聚合抗扇出退化**：针对大批量失败（如 1,000 条文档级拒绝 × 1,000 个目标节点），`summarizeRejections` 在扇出前单次 O(N) 预聚合计数与有界尾部指引，将每节点记录成本降至 O(1)（实测 1,000×1,000 反馈开销 < 50ms）。

### 5. 原子事务补丁引擎与 Profile 漂移防御（`src/patch-engine.cjs`）

`applyBeatPatches` 严格按 **全量预检 → 内存提交 → 外科渲染 → 固定 Profile 重解析不变式校验 → 自动 Profile 漂移校验** 5 阶段执行，任一阶段失败整批原子回滚并返回原始 `markdown`：

1. **身份与并发门禁**：校验节点存在、批次内无重复目标、`humanLocked` 拒绝（除非显式 `allowUnlockOverride`）、强制非空 `expectedNodeRev`（除非严格布尔 `force === true`）。
2. **结构边界与策略校验**：
   - `findStructuralBoundaryViolation` 拦截未围栏结构标题（WeChat H2/H3，通用/PRD/飞书/XHS H1–H4）、未闭合代码围栏、未闭合 `:::callout`、文首 YAML Frontmatter `---` 注入、标题换行及 `newHeading` 显式 ID 劫持/移除；
   - `normalizeForPolicyCheck` 执行 Unicode NFKC 折叠并剥离零宽字符/软连字符/双向控制符/BOM，同时覆盖 `newHeading` 与 `newContent`；
   - 依 Profile 执行禁词、模糊词（默认警告 / `strictWarnings` 拒绝）、移动端节奏（24 / 160 / 320 字）与 `validRefIds` 孤立锚点检查。
3. **补丁后不变式校验（`verifyPostPatchInvariants`）**：用当前已解析的 `profileId` 重解析产物，验证节点数量、顺序、ID、类型、锁定节点内容/修订号、未改节点字节与已改节点 `nodeRev` 全部严格一致。
4. **自动 Profile 漂移全量验证**：当调用方使用默认/显式 `profile: 'auto'` 时，强制运行 `detectDocumentProfile(nextMarkdown)`：
   - 若检测到 `afterProfileId !== beforeProfileId`，以 `profile: 'auto'` 重解析并与固定 Profile 产物逐节点比对；
   - 任何受保护锁定节点失锁或身份改变 → 原子回滚并报 `PROFILE_DRIFT_LOCK_BYPASS`；
   - 无锁文档但节点数量、ID、类型、锁态、正文或 `docRev` 发生偏移 → 原子回滚并报 `PROFILE_DRIFT_DETECTED`；
   - 反馈归因通过 `{ attributeToAttemptedTargets: true }` 精准写入尝试修改的 `attemptedNodeIds`，同时在诊断对象中保留 `affectedLockedNodeIds` 供审计。

### 6. Myers Unified Diff（`src/diff.cjs`）

- 零依赖 Myers O(ND) 最短编辑脚本，先做首尾公共行裁剪使大文档单段改写保持 O(变更行数)；
- 对角线 trace 仅保存活跃带 `[-(d+1) .. +(d+1)]` 控制内存，超大差异时安全降级；
- 行切片保留每行自身的尾换行状态，准确在任意 hunk 中输出标准 `\ No newline at end of file`（即使同时伴随其他行修改）。

### 7. 生产级文件与流水线适配器（`src/adapters.cjs`）

- **原子写盘（`atomicWriteBufferSync`）**：在目标文件同目录以 `'wx'` 独占创建临时文件 → 完整写入并 `fs.fsyncSync` 刷盘 → 关闭句柄 → `fs.renameSync` 原子替换；遇到 Windows 常见的瞬态 `EPERM` / `EBUSY`（及 Win32 `EACCES`）执行有界指数退避重试（基于 `Atomics.wait`，零忙等 CPU 占用）；若最终失败则立即清理 `.tmp` 文件避免残留。
- **不可变快照与恢复（`applyPatchesToFile` / `restoreFromBackup`）**：
  - 写前先以原样 `Buffer` 原子写入 `<file>.<timestamp>.<sha8>.<nonce>.bak` 并复核 SHA-256，确认备份完整后再原子替换目标文件；
  - `dryRun: true` 或任一补丁拒绝不创建备份目录、不写任何 `.bak`；
  - `restoreFromBackup` 支持可选 `expectedSha256` 校验，原子写回后再读盘校验恢复后的 SHA-256 与字节长度完全匹配。
- **多轮流水线适配器（`createBatchPatchRunner`）**：封装 `runRound`、`runFileRound`、`extractSlice`、`planBlastSlices`，跨轮共享 `PatchFeedbackTracker` 并自动将失败的合法目标转为可直接投喂 LLM 的 `retrySlices`，将 `HUMAN_LOCKED` / `NODE_NOT_FOUND` 路由到 `blockedNodes`。

---

## 四、三轮 Codex 对抗性评审与加固全记录

| 轮次 | 级别 | 编号与问题 | 根因修复与回归测试 |
|---|---|---|---|
| **R1** | P0 | Fix 1：非无损重排丢失 Frontmatter / CRLF / 缩进 / 列表 | 引入精确字符偏移 span + `renderBeatGraph` 外科拼接（`tests/r1-fixes.test.cjs`） |
| **R1** | P0 | Fix 2：正文注入 `###` / `##` / 未闭合围栏移位 `HUMAN_LOCKED` | `findStructuralBoundaryViolation` + 补丁后全量不变式回滚 |
| **R1** | P1 | Fix 3：重复显式 ID 覆盖与空 CAS 绕过 | `DUPLICATE_EXPLICIT_ID`（含行号）、两遍无冲突分配、强制非空 `expectedNodeRev` |
| **R1** | P1 | Fix 4：代码围栏与行内代码中的假标题/假锚点误解析 | CommonMark §4.5 围栏与反引号配对剥离 `stripMarkdownCode` |
| **R1** | P1 | Fix 5：零宽字符/全角字符绕过禁词与 `newHeading` 漏检 | `normalizeForPolicyCheck`（NFKC + 不可见字符剥离）同时校验标题与正文 |
| **R1** | P1 | Fix 6：`demoToAssets` 顺序依赖与多跳环路漏报 | 双向邻接表 + 排序确定性 BFS |
| **R1** | P1 | Fix 7：大文档全量切片 O(N²) 退化 | `WeakMap` 缓存章节位置、字符总数与 `writerPacket` 索引 |
| **R2** | P1 | Fix 1：CLI `--lock --dry-run --write` 误把 `--dry-run` 当值并落盘 | `parseArgs` 在 I/O 前拦截 option-like 值参数返回退出码 `2`（保留 `-` 给 stdin）（`tests/r2-codex-fixes.test.cjs`） |
| **R2** | P1 | Fix 2：改写标题触发 `auto` 漂移绕过 PRD 审批锁 | `applyBeatPatches` 补丁后自动复检 Profile 并以 `PROFILE_DRIFT_LOCK_BYPASS` 回滚 |
| **R2** | P1 | Fix 3：已批准 H2 下嵌套 H3/H4 未继承锁，独立已批准 H1 降级为可写标题 | 祖先栈 `autoLocked` 继承 + `soleH1IsAutoLocked` 保护 |
| **R2** | P1 | Fix 4：`候选标题/封面文案` 强制切回 WeChat 导致小红书广告法失效 | 共享标题改为加权证据，仅在无竞争信号时直选 WeChat |
| **R2** | P1 | Fix 5：无标题文档文首 UTF-8 BOM 落入可编辑区间被补丁吞掉 | 首行 span 自动避开 `0xEF 0xBB 0xBF` 并保真回写 |
| **R2** | P2 | Fix 6：同行改写与 EOF 换行变更共存时 diff 丢失 `\ No newline` 标记 | `splitLinesForDiff` 每行独立携带 `\n` 状态 |
| **R2** | P2 | Fix 7：2,000 条批量拒绝触发 O(N²) 过滤 | `rejectionGroupCache` + 按节点 O(N) 分组 |
| **R3** | P1 | Fix 1：PRD 末尾单个 `#release` 标签被小红书劫持导致审批锁失效 | 孤立单标签降权至弱证据（2 分），保留 ≥2 标签/XHS 锚点高置信识别（`tests/r3-hardening.test.cjs`） |
| **R3** | P1 | Fix 2：无锁文档自动 Profile 漂移静默改变 `docRev` 与节点身份 | `auto` 漂移无条件重解析比对，不一致时以 `PROFILE_DRIFT_DETECTED` 原子回滚 |
| **R3** | P1 | Fix 3：CLI `--out ""` / `--out=""` 回退覆盖输入文件 | 除显式 `--instruction=""` 外拒绝所有空值参数并在 I/O 前返回退出码 `2` |
| **R3** | P1 | Fix 4：1,000 条文档级拒绝 × 1,000 目标扇出退化 | `summarizeRejections` O(1) 预聚合有界摘要，1,000×1,000 反馈开销 < 50ms |
| **R3** | P2 | Fix 5：漂移回滚把失败归因记在未碰触的锁定节点 `SEC-02` 上 | 回滚路径启用 `attributeToAttemptedTargets`，指引精准投送尝试者并保留 `affectedLockedNodeIds` |

---

## 五、A2ABreak v2.0 多 Agent 安全基线映射

依据本地基线 `main/engineering/security/a2abreak/a2-abreak-多-agent-安全基线与-11-项方案索引`（**基线版本：v2.0，共 18 项**），对本仓库边界内的控制点与结构性边界逐项映射如下：

### 1. 本仓确定性落地的适用项（7 项）

| 编号 / 方案标题 / 基线版本 | 执行组件与代码控制点 | 验收办法与当前实测结果 |
|---|---|---|
| **A2AB-03 / 上下文归属与跨租户隔离 / v2.0**（委派上下文最小切片投影） | `src/slice-extractor.cjs`：`extractMinimalEditSlice` 仅投影目标节点正文、受控邻句桥与绑定 `FACT/DEMO`；`createBatchPatchRunner.planBlastSlices` 仅向未锁受影响节点派发切片 | `tests/patcher.test.cjs`、`tests/r1-fixes.test.cjs`（Fix 7）、`tests/adapters.test.cjs`（Adapters 6）：实测通过（仅绑定目标事实，未泄漏无关段落） |
| **A2AB-05 / 产物分块校验与断流恢复 / v2.0**（增量完整性校验与可验证恢复） | `src/beat-graph.cjs`：每节点 SHA-256 `nodeRev` + 整篇 `docRev`；`src/adapters.cjs`：`applyPatchesToFile` 先原子落盘 `.bak` 并校验 SHA-256 再原子替换目标文件，`restoreFromBackup` 读回校验 SHA-256 | `tests/r1-fixes.test.cjs`（Fix 1）、`tests/adapters.test.cjs`（Adapters 2/4/5）：实测通过（含 BOM/CRLF 字节一致与 EPERM/EBUSY 重试） |
| **A2AB-06 / 并发状态版本与审批绑定 / v2.0**（原子版本锁与防审批覆盖） | `src/patch-engine.cjs` & `src/beat-graph.cjs`：强制非空 `expectedNodeRev` CAS、人工锁 `humanLocked`、PRD 审批章节及嵌套 H3/H4 自动锁、独立已批准 H1 保护、`PROFILE_DRIFT_LOCK_BYPASS` 漂移回滚 | `tests/patcher.test.cjs`、`tests/r1-fixes.test.cjs`（Fix 2/3）、`tests/r2-codex-fixes.test.cjs`（Fix 2/3）、`tests/r3-hardening.test.cjs`（Fix 1）：实测通过 |
| **A2AB-10 / 委派环路检测与全链预算 / v2.0**（无环图遍历与有界重试控制） | `src/blast-radius.cjs`：`visited` Set 无环确定性 BFS；`src/slice-extractor.cjs`：`PatchFeedbackTracker` 有界桥接窗口（`1..3` 句）与有界 `maxGuidanceItems`（默认 `5`）+ O(1) 预聚合 | `tests/r1-fixes.test.cjs`（Fix 6）、`tests/r2-adaptive-ux.test.cjs`（R2-A6/A7）、`tests/r3-hardening.test.cjs`（Fix 4）：实测通过 |
| **A2AB-12 / 控制面与数据面隔离及跨代理信息流控制 / v2.0**（禁止正文数据篡改文档控制结构） | `src/patch-engine.cjs`：`findStructuralBoundaryViolation` 拦截未围栏标题/未闭合围栏/Callout/Frontmatter/标题换行/ID 劫持；`normalizeForPolicyCheck` NFKC+不可见字符剥离；`PROFILE_DRIFT_DETECTED` 阻断通过内容注入切换 Profile | `tests/r1-fixes.test.cjs`（Fix 2/4/5）、`tests/r2-codex-fixes.test.cjs`（Fix 4/5）、`tests/r3-hardening.test.cjs`（Fix 1/2）：实测通过 |
| **A2AB-15 / 工具生态与跨协议供应链及混淆代理防护 / v2.0**（零三方供应链与严格工具入口校验） | `package.json` 零外部依赖；`atr-manifest.json` 声明确定性零 Token CLI 工具面；`bin/agnes-patch.cjs` 在 I/O 前拒绝 option-like 值参数与空 `--out ""`，防止参数混淆覆盖文件 | `tests/r2-adaptive-ux.test.cjs`（R2-B2）、`tests/r2-codex-fixes.test.cjs`（Fix 1）、`tests/r3-hardening.test.cjs`（Fix 3）、`tests/adapters.test.cjs`（Adapters 8）：实测通过 |
| **A2AB-18 / 多跳因果审计、防篡改溯源与联合事件响应恢复 / v2.0**（原子事务回滚、精确归因与恢复） | `src/patch-engine.cjs`：全批原子回滚、诊断携带 `attemptedNodeIds` / `affectedLockedNodeIds`、`attributeToAttemptedTargets` 归因；`src/diff.cjs`：GNU Unified Diff；`src/adapters.cjs`：不可变 `.bak` 与 SHA-256 恢复 + `runner.getHistory()` | `tests/r2-codex-fixes.test.cjs`（Fix 6/7）、`tests/r3-hardening.test.cjs`（Fix 5）、`tests/adapters.test.cjs`（Adapters 1/2/3/6/7）：实测通过 |

### 2. 结构性不适用项（11 项，由上层多 Agent 编排器负责）

本仓库是**本地纯确定性文档 AST/补丁库与 CLI**，不包含网络协议栈、身份认证服务器、持久化向量记忆或任意代码沙箱，因此以下控制项在本单仓边界外，集成至分布式多 Agent 系统时需由上层宿主/编排器实施：
- **A2AB-01 / 02（技能注册与 Agent Card JWS / WIMSE 身份）**：无远程 Agent 发现、技能注册表或 Card 签发。
- **A2AB-04 / 07（SSE 长连接撤权与 Webhook 出站 DLP）**：无 HTTP/SSE 长连接推送或外部回调出站。
- **A2AB-08 / 09 / 11（RAR 结构化授权、多跳事务令牌与中断任务租约）**：无跨服务 OAuth/Token 委派或异步长任务租约管理器（上层编排器应将本库的 `lockedNodeIds` / `expectedNodeRev` 绑定至其任务租约与审批主体）。
- **A2AB-13 / 14（多代理通信拓扑剪边与共享 RAG/长期记忆防投毒）**：无跨代理消息总线或持久化共享记忆库（上层可在写入前通过本库切片隔离与锚点白名单 `validRefIds` 降低扩散面）。
- **A2AB-16 / 17（执行沙箱防 IP 泄露与拜占庭盲审共识）**：本库仅处理纯文本 Markdown AST 与指定文件原子写盘，不执行模型生成代码，也不含多模型投票共识层。

> 注：以上映射仅声明本仓库已通过本地单元测试与对抗性回归验证的确定性代码控制点，不替代部署态端到端多 Agent 系统的渗透与合规验收。

---

## 六、跨平台架构与 CI 保障

- **行尾与可执行位契约**：`.gitattributes` 强制仓库全部文本与 `bin/*` 使用 LF；`bin/agnes-patch.cjs` 受 `tests/adapters.test.cjs` 与 `.github/workflows/ci.yml` 双重校验零 `\r` 字节与 `#!/usr/bin/env node\n` shebang，同时测试目标文档自身的 CRLF 与 UTF-8 BOM 仍由 AST/适配器端到端字节级保留。
- **三操作系统矩阵验证**：`.github/workflows/ci.yml` 在 `ubuntu-latest`、`macos-latest`、`windows-latest` × Node `20` & `22` 持续验证测试套件、性能基准、CLI 帮助与 POSIX 直接执行。
