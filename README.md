# agnes-beat-patcher

段落级可寻址 Beat AST、事实/素材依赖爆炸半径 DAG、最小上下文切片器与 CAS 乐观锁局部改稿引擎（零三方依赖）。

## 核心能力
- `src/beat-graph.cjs`：解析带锚点公众号 Markdown 为节点树（`TITLE_* / COVER / BEAT-* / SELF_CHECK`），维护每节点独立 `nodeRev` 与双向 `node ↔ FACT/DEMO/ASSET/GAP` 依赖图。
- `src/blast-radius.cjs`：O(1) 变更爆炸半径追踪（换图、改事实、补 GAP 瞬间定位受影响段落，其余段落免重审）。
- `src/slice-extractor.cjs`：抽出单段最小编辑上下文（含前后衔接句 + 仅绑定事实），实测省 75%+ Token。
- `src/patch-engine.cjs`：CAS 乐观并发补丁 + 人工锁定防覆盖（`A2AB-06`）+ 局部增量审校 + 重建完整 Markdown。

## 快速运行
```bash
npm test
npm run bench
```
