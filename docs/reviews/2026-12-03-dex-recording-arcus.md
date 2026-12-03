# R3 独立代码审查记录：实盘逐笔录制接入 Arcus 参考源

- **日期与分支**：2026-12-03，`live_recording_arcus_source`（原基于 `2b518d1` `v0.159.1`，经 `4948032` `v0.160.1` 后最终变基至 `2454c3d` `v0.160.2`）
- **拟发布版本 / 回滚目标**：`v0.161.0` / `v0.160.2`
- **风险定级**：R3（`ticks.sqlite` 新增表 `pair_ref_sources`；录制工作线程新增只读外网来源 `api.arcus.xyz` / `wss://api.arcus.xyz/v1/ws`；持久化配置 `tickRecording` 新增场所键 `arcus`；只读接口 `/api/varlighter/ticks` 与只读 MCP 放行 `leg=arcus`）
- **变更范围**：
  - 后端：`src/varlighter/arcus-ticks.ts`（新增）、`src/varlighter/tick-store.ts`、`src/varlighter/recorder.ts`、`src/varlighter/tick-worker.ts`、`src/varlighter/recording.ts`、`src/varlighter/engine.ts`、`src/dex/host.ts`
  - 工具与预览：`tools/mcp/readonly.ts`、`tools/varlighter/pull.ts`、`scripts/dev-varlighter.ts`
  - 前端：`web/src/varlighter/varlighter-form.ts`、`web/src/varlighter/RecordingPanel.tsx`、`web/src/varlighter/VarLighterPage.tsx`
  - 测试：`test/dex-arcus-ticks.test.ts`（新增）、`test/dex-ticks.test.ts`、`test/dex-binance-ticks.test.ts`、`test/varlighter-local.test.ts`、`test/mcp-readonly.test.ts`、`test/read-token.test.ts`、`web/test/varlighter-form.test.mjs`
  - 文档：`docs/dexspread.md`（第 30.5、46.1、48 节）、`docs/frontend.md`、`docs/mcp.md`、`docs/live-results.md`、`docs/reviews/2026-12-03-dex-recording-arcus.md`

---

## 一、审查轮次与结论

### 第 1 轮独立只读审查（`research` 子代理，对照 `docs/code-review.md` 与 `LESSONS.md`）
- **结论**：`PASS（0 P0 / 0 P1 / 2 P2 / 2 P3）`
- **核实无问题的内容**：
  - **存储隔离与可回滚性**：`pair_refs` 严格保留专供 Binance 使用，Arcus 映射独立落在 `pair_ref_sources (pair, source, leg, at)`，`prune(cutoff)` 分表清理，`openTickReader().refOf(pair, source)` 对无表旧库回退 `null`；回滚至 `v0.160.2` 时旧版忽略 `pair_ref_sources` 并静默忽略 `tickRecording.venues.arcus`，`ticks` 表内 `arcus:*` 行随 `legs` 7 天保留期自动清理。
  - **执行面隔离与线程边界**：验证 `src/service/main.ts` 运行时可达集未引入 `src/varlighter/**`（`executor-reachable: 368`，`varlighter-leaked: []`）；`tick-worker.ts` 仅透传 `proxyEnvOnly()` 9 个代理环境变量白名单，无凭据接触；`read-token.ts` 与 `tools/mcp/readonly.ts` 放行范围收口在 `['a', 'b', 'binance', 'arcus']`。
  - **Arcus 协议与生命期**：目录校验（`ONLINE`、`PERPETUAL`、`USD`/`USDT`/`USDC` 与正则）、`anySignal` 超时中止、`lookupArcusMarket`/`scaledMarks` 防误缩放 `K` 开头代码（如 `KO`）、按配对独立 ±5% 核价、`bbo` 初始快照与仅价格变化去重、空侧/倒挂即时 `gap` 断点、45s `ping` / 90s 静默重连 / 指数退避与 `close()` 清理。
  - **并发开关与仅录参考腿恢复**：`setEnabled` 串行队列、停写清态与 `workerTickSink.retryRefs` / `directTickSink.retryRefs` 对称重启恢复；前端对缺少 `venues.arcus` / `record.arcus` 的老后端或关闭态安全显示并隐藏旧报错；`pull.ts` 腿键正则校验与多配对共用参考腿去重拉取。

| 级别 | 位置 | 问题与处置 |
| --- | --- | --- |
| P2-1 | `src/varlighter/arcus-ticks.ts:104-299` | 与 `src/varlighter/binance-ticks.ts:44-236` 共用目录轮询、按配对核价与 WS 生命周期骨架。**已登记**：为保护现网 Binance 源零改动避免回归风险，暂保留各自独立实现；后续再修改参考腿公共状态机或接入第 3 个参考源时先抽离共享模板。 |
| P2-2 | `test/dex-arcus-ticks.test.ts`、`test/read-token.test.ts:779` | 缺 3 项边界覆盖：(1) `CONNECT_TIMEOUT_MS`（20s）握手超时与重连断点；(2) `v0.160.2` 及之前存量 `pair_refs` 库在线升级写入 `pair_ref_sources` 共存及 `prune` 清理；(3) 真实 HTTP + 只读令牌 `GET /api/varlighter/ticks?leg=arcus` 的 200 与 404 `arcus_unmapped`。**已修复关闭**：全部 3 项用例已在第 2 轮前补齐并实测通过。 |
| P3-1 | `src/varlighter/arcus-ticks.ts:182-188` | 收到非致命 `error` 帧记录 `error` 直至 `onopen` 或目录刷新成功清除（与 `binance-ticks.ts` 一致）。保留现状，便于暴露单标的订阅异常。 |
| P3-2 | `tools/mcp/readonly.ts:22,261` | 既有遗留：`PAIR_KEY` 正则未含 `xyz`（非本次引入）。**注**：变基到 `v0.160.1`（含 `v0.160.0` `mcp-adaptive-arb`）后已由主线改用 `VENUE_IDS` 解决。 |

### 第 2 轮独立只读增量复审（新开 `research` 子代理，仅核查 P2-2 修复与代码范围）
- **结论**：`PASS（0 P0 / 0 P1 / 0 新增 P2）`
- **复核结果**：
  - 逐项核实 `test/dex-arcus-ticks.test.ts:198-265` 覆盖 `CONNECT_TIMEOUT_MS`（恰好等于不触发、`+1ms` 断开并 1s 退避重连及断点写入）和存量库升级共存及按时间分别 `prune` 清理；
  - 核实 `test/read-token.test.ts` 经 `createExecutorServer` + `openVarLighter` + `localDexForward` 验证 `['system']` 令牌 `403`、`['portfolio']` 令牌 `200`（`arcus:NVDA-USD`）与未映射 `404 arcus_unmapped`；
  - 确认 `src/`、`web/`、`tools/` 无未受审新增改动且 `src/varlighter/binance-ticks.ts` 零 diff，P2-1 登记符合 `docs/code-review.md` 规则。

### 变基至 `v0.160.1` 后冲突合并复核
- 变基过程中解决 `tools/mcp/readonly.ts`、`test/mcp-readonly.test.ts`、`docs/dexspread.md` 与 `docs/mcp.md` 共 4 处合并冲突（`test/read-token.test.ts` 自动合并），完整保留主线 `arb`/`arb_history`/`VENUE_IDS`/`47.3` 改动并将版本号与回滚目标统一更新为 `v0.161.0` / `v0.160.1`；变基后经独立只读子代理复核合并 diff 通过。

### 变基至 `v0.160.2` 后主线同步核对
- 再次变基至 `2454c3d`（`v0.160.2`）零冲突；主线差异仅涉及 F1 在线更新交接（`deploy/component-digests.mjs`、`src/control/probe.ts`、`src/service/update*`、`test/architecture.test.ts`、`test/update.test.ts` 等），与本次改动零重叠，已将回滚目标统一更新为 `v0.160.2`。

---

## 二、验证汇总

### 本地已运行（变基至 `v0.160.2` 定稿后）
- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（exit 0）。
- `pnpm build:web`（Vite 8.2.2，2171 modules，built in 457ms）：通过（exit 0）。
- `node deploy/component-digests.mjs .`：通过（exit 0，验证 `executor` 未导入 `src/varlighter/**`，临时指纹文件已清理）。
- 受影响测试复验（`node --test --test-reporter=tap test/architecture.test.ts test/dex-arcus-ticks.test.ts`）：**12/12 通过**（0 failed，0 skipped）。
- 此前于 `4948032`（`v0.160.1`）基线已通过且源码未再变更的验证（待新分支 CI 全量复验）：
- 8 组目标测试集（`test/dex-arcus-ticks.test.ts`、`test/dex-ticks.test.ts`、`test/dex-binance-ticks.test.ts`、`test/varlighter-local.test.ts`、`test/mcp-readonly.test.ts`、`test/architecture.test.ts`、`web/test/varlighter-form.test.mjs`、`test/varlighter.test.ts`）：**194/194 通过**（0 失败，0 跳过）。
- 真实 HTTP + 只读令牌 `leg=arcus` 定向测试（`node --test --test-reporter=tap "--test-name-pattern=打码覆盖 problem 与 note" test/read-token.test.ts`）：**1/1 通过**（避开了 Windows NTFS 不支持 POSIX `0o600` 的既有第 6 项权限断言）。
- 无头浏览器双视口验收（变基前于 `scripts/dev-varlighter.ts --port 4748` 执行，`1280×800` 与 `390×844`；变基未改动任何 `web/` 前端代码或 `scripts/dev-varlighter.ts`，并在变基后重跑了 `pnpm build:web` 与 `web/test/varlighter-form.test.mjs`）：核验 7 枚场所复选框、双参考腿实时状态与计数、`Arcus 参考腿` 取消/刷新保持/重开恢复、总开关 `OFF→ON` 恢复、零 Console/Page/CSP 错误及移动端零横向溢出（`overflowingCount = 0`）；预览服务已停。
- 实测 Arcus 公共接口（开发机直连 `https://api.arcus.xyz/v1/markets` 与 `wss://api.arcus.xyz/v1/ws`）：确认 `GET /v1/markets` 92 个永续合约结构与 `bbo` `subscribe`/`subscribed`/`channel_data`/`ping`/`unsubscribe`/离线 `error` 报文格式。

### 未运行
- 本地全量 `pnpm test`、Linux `deploy/test-install.sh` 与 `systemd` 验收（Windows 环境由 GitHub Actions Ubuntu CI 执行）。
- 真实服务器生产代理环境下长期运行 Arcus 参考源的连通稳定性、库增长比例与仅开 `Arcus 参考腿` 重启恢复（已登记至 `docs/live-results.md`）。
