# R3 独立代码审查记录：逐笔录制开关与 Var 交易所接入

- **分支与基准**：`dex_recording_switch_var`（基于 `5e7a21a`，`v0.157.0`）
- **拟发布版本 / 回滚目标**：`v0.158.0` / `v0.157.0`
- **风险定级**：R3（新增 `varlighter.sqlite` 持久化状态 `tickRecording`、运行时启停录制写入端与交易信号/Binance 参考腿过滤、新增会话写接口 `POST /api/varlighter/recording`、接入 `var:` 分钟轮询逐笔落库）
- **改动范围**：
  - 后端：`src/varlighter/recorder.ts`、`src/varlighter/views.ts`、`src/varlighter/engine.ts`、`src/dex/host.ts`、`tools/mcp/readonly.ts`
  - 前端：`web/src/varlighter/varlighter-form.ts`、`web/src/varlighter/RecordingPanel.tsx`、`web/src/varlighter/VarLighterPage.tsx`、`web/src/styles.css`
  - 测试：`test/dex-ticks.test.ts`、`test/dex-binance-ticks.test.ts`、`test/dex-scalp.test.ts`、`test/read-token.test.ts`、`web/test/varlighter-form.test.mjs`
  - 文档：`docs/dexspread.md`（第 30、46 节）、`docs/frontend.md`、`docs/live-results.md`

---

## 一、审查轮次与结论

### 第 1 轮独立只读审查（`research` 子代理，对照 `docs/code-review.md`）
- **结论**：`PASS（0 P0 / 0 P1 / 3 P2 / 3 P3）`
- **P2 问题与处置**：
  1. **`src/varlighter/recorder.ts:371-393, 404`（总开关关闭同步清态与跳过 `teardownSink` 竞态）**：已修复。将 `legs`、`refsSent`、`lastBlocked`、`workerError`、`stats.storage`、`stats.binance` 的清理移入串行 `transition` 队列的 `!desiredEnabled` 分支，并将 `setLegs` 关闭分支改为直接返回，保证同一事件循环内 `setEnabled(false); setEnabled(true);` 跳过卸载时完整保留既有跟踪腿与单调游标。
  2. **`test/dex-ticks.test.ts` 与 HTTP 鉴权/CSRF 测试缺口**：已补齐全部 4 类边界测试——(a) 异步 `teardownSink`（`target.close()` 未完成期间并发 `setEnabled(true)` 必须等待旧 sink 关闭后才新建）；(b) 引擎重叠调用 `Promise.all([off, on])`；(c) `workerTickSink` 运行时异步 `exit` 触发 `lost` 并于 `TICK_RESPAWN_MS` 后重拉起恢复；(d) 经真实 `http.ts` 路由验证 `POST /api/varlighter/recording`（只读令牌 `403 read_only`、缺 `x-pa-executor: 1` `403 csrf`、合法会话+CSRF 到达控制器 `409 recording_unavailable`）。
  3. **`docs/dexspread.md` 审查记录待补与局部写法**：已修正第 1841 行 `rhs|var` 为 `<其他场所>:...|var:...`，创建本审查记录并按最终定稿后的实测更新第 46.4 节验证摘要。
- **P3 问题与处置**：
  1. `web/src/varlighter/RecordingPanel.tsx` `toggleVenue` 未检查写入端异常状态：已修复，开启分场所且总开关已开但 `updated.error || updated.on === false` 时返回 `warning` 提示。
  2. `web/src/varlighter/RecordingPanel.tsx` 与 `src/varlighter/binance-ticks.ts` 关闭 Binance 后残留历史连接错误：已在 `RecordingPanel.tsx` 按 `binanceEnabled` 隐藏过期 `ref?.error`（保留 `binance-ticks.ts` 目录错误记录以免吞掉实际配置异常）。
  3. `workerTickSink` 异步退避期间提交 `{ enabled: true }` 等待 `TICK_RESPAWN_MS`（30s）或先关再开恢复：属预期有界恢复，留作现状。
  4. 附注（既有代码，非本次引入）：`tools/mcp/readonly.ts` `PAIR_KEY` 正则仍未含 `xyz`。

### 第 2 轮独立只读增量复审（`research` 子代理，仅看 P2/P3 修复差异与边界测试）
- **结论**：`PASS（0 P0 / 0 P1 / 0 P2，全部第 1 轮代码/测试 P2 与 P3-1/P3-2 已确认关闭）`

---

## 二、合并前验证汇总（按最终代码定稿前后如实划分）

### 最终源码与测试定稿后实测
- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（exit 0）。
- `pnpm build:web`（Vite 生产构建）：通过（exit 0）。
- `node deploy/component-digests.mjs .`：通过（exit 0；`executor` 未引入 `src/varlighter/**`，已清理临时 `.control/.dex/.executor/.market-sha256` 文件）。
- 7 个直接相关测试文件（`test/dex-ticks.test.ts`、`test/dex-binance-ticks.test.ts`、`test/dex-scalp.test.ts`、`test/varlighter.test.ts`、`test/varlighter-local.test.ts`、`test/mcp-readonly.test.ts`、`web/test/varlighter-form.test.mjs`）：**180/180 全部通过（0 失败，0 跳过）**。
- `test/read-token.test.ts`：**21/22 通过**；仅第 6 项在 Windows NTFS 上因无 POSIX `0o600` 文件权限位失败（`438 !== 384`，属既有平台差异），所有只读令牌拦截与 `POST /api/varlighter/recording` 的 `403 read_only` / `403 csrf` / `409 recording_unavailable` 用例全部通过。

### 修复前（R1 阶段）执行、本轮未重跑的验收
- 无头浏览器验收（`node scripts/dev-varlighter.ts --port 4739`、`1280×800` 与 `390×844`）：验证 `逐笔录制总开关` 与 6 场所复选框、`Var`/`Binance 参考腿` 开关切换及总开关 `OFF→刷新→ON→刷新` 持久化，无控制台错误与严格 CSP 违规（移动端 `390` 宽度下录制面板内部换行正常，页面既有 `.app-shell` 侧栏左偏非本次引入）；R1 后 `RecordingPanel.tsx` 仅调整了 `toggleVenue` 警示文案与关闭 Binance 时隐藏 `ref?.error` 两处逻辑，未改动布局样式并已重跑 `pnpm check` 与 `pnpm build:web`。

### 本机未运行（交由 CI 与线上实测）
- 全量 `pnpm test`、Linux `deploy/test-install.sh` 与真实 `systemd` 多组验收（由 GitHub Actions Ubuntu CI 执行）。
- 真实线上服务器开启 Var 登录态 token 与实时行情后的长期采样落库验证（已记入 `docs/live-results.md`）。
