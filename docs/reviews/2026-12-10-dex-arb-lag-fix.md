# 代码审查记录：DEX 价差「自适应套利」页卡顿与缓存抖动根因修复

- **日期**：2026-12-10
- **风险等级**：R3（改动自适应参数缓存失效、错峰 TTL、临期预刷新与后台预热队列，关联实盘开平仓热路径参数供给）
- **回滚版本**：`v0.254.0`（`8abe4fe6`；无 SQLite DDL 与配置格式变更，`ArbView.settingsRevision` 为向后兼容可选字段，可直接 `sudo bash install.sh --version v0.254.0` 回退）
- **关联文档**：[docs/dexspread.md](../dexspread.md) 第 78 节
- **提交范围**：`origin/main..HEAD`（功能基线 `a8c88b47`，审查修复 `d0187be4`；审查在变基前基线 `a60ff35a` 与修复提交 `07e055f2` 上完成，变基至 `v0.254.0` 零冲突、代码差异等价）

## 首轮独立 R3 审查（高深度只读审查员）

- **结论**：P0 0 项，P1 2 项，P2 2 项，P3 1 项（修复后复审）
- **核查要点**：实盘热路径（`evaluateSampleSteps`、`holdParams`、`gateOf`、`overrideL2`）同步保鲜与 `arbPairSignature` 字段完备性；全部配置/目录/平仓/实盘限额失效路径；`warmBackground` 与 `loop()` 生命周期及停服退出；前端并发加载、预热态、乐观锁与零内联样式（CSP）；单测与双视口浏览器验收覆盖。
- **发现清单**：
  1. **[P1]** `web/src/varlighter/VarLighterArb.tsx`：`changePairMode` 优先读取 30s 后台慢轮询 `stateView.settings.revision` 而非每 5s 刷新的 `ArbView.settingsRevision`，跨页签改配置后最长 30s 内切配对模式可能触发 409 `stale_revision`。
  2. **[P1]** `web/src/varlighter/ArbAdaptivePanel.tsx`：冷候选元数据变更返回 `adaptive: null` 且 `/arb/history` 在途或报错时，`activeCurrent = liveAdaptive ?? histAdaptive` 回退展示旧口径 `history.current`（「自适应就绪」），与表格行预热态/10× 费率冲突。
  3. **[P2]** `web/src/varlighter/VarLighterArb.tsx` & `VarLighterPage.tsx`：未开启 XYZ 组合且后台 `/state` 未就绪或失败时，开启组合按钮静默禁用缺少状态提示与重试入口。
  4. **[P2]** `test/dex-arb-adaptive.test.ts` & `web/browser/varlighter-arb-loading.test.mjs`：部分等待使用固定时长 `settle`，在并发 CI 下存在偶发抖动风险；缺少实盘 `liveSettings.limits` 失效、两项 P1 回归以及双视口独立引擎隔离。
  5. **[P3]** `src/varlighter/engine.ts`：时钟回拨（`time < hit.at`）时 `previous` 与冷候选暂用旧快照未排除未来时间戳快照。

## 修复与二轮增量独立复审

- **修复提交**：`d0187be4`（原 `07e055f2`）
  1. 对调 `changePairMode` 乐观锁优先级为 `dataRef.current?.settingsRevision ?? stateViewRef.current?.settings.revision` 并同步第 78.2 节文档。
  2. `ArbAdaptivePanel` 将历史响应与口径键 `scopeKey`（含 `targetKey`、配置、实盘限额、双腿 `growthMode`、往返费率，不含 `adaptive.at`）绑定，口径变更且 `adaptive === null` 时立即清出旧 `history` 进入「参数预热中」。
  3. `VarLighterPage` 透传 `stateFailure` 至 `VarLighterArb`，`!stateView` 时在按钮旁提示同步中或失败重试。
  4. 将固定延时等待替换为条件轮询 `waitUntil`，补充实盘 `liveSettings.limits` 失效与时钟回拨单测；浏览器验收改为双视口各自独立引擎顺序执行并覆盖两项 P1 回归。
  5. `arbSnapshotCacheHit` 收紧 `prevValid = metaValid && time >= hit!.at`，时钟回拨时不复用未来快照做 EMA 平滑也不在冷候选视图展示未来快照。
- **二轮复审结论**：**P0 / P1 / P2 / P3 全部归零，满足 R3 合并门槛。**

## 本地验证结果

- `pnpm check`：通过（0 错误）
- `pnpm build:web`：通过
- 定向单测：`node --test --test-reporter=dot test/dex-arb-adaptive.test.ts test/dex-l2-arb.test.ts test/dex-margin-guardian.test.ts test/dex-spread-hotpath.test.ts test/varlighter.test.ts web/test/varlighter-arb-form.test.mjs web/test/varlighter-arb-viz.test.mjs web/test/varlighter-form.test.mjs` 全部通过
- 无头 Chrome 双视口验收：`node --test --test-reporter=spec web/browser/varlighter-arb-loading.test.mjs`（`1280×800` 与 `390×844`）通过，0 CSP 违规、0 API 报错、0 横向溢出

## 遗留项

无。
