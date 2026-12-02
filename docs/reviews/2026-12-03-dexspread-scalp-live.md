# Entropy 单边剥头皮实盘与多标的调优预设 R3 审查记录

2026-12-03，R3（新增 Entropy 单边剥头皮实盘状态机、分标的独立参数配置与 5 套 72h 调优预设、`SCALP_CLIENT_ID_BASE` 区间隔离、跨模块互斥与共享 `expectedEntropy`/`committedEntropy`/统一账户保证金协同、`503` 事务型写入回滚、端到端 20s/25s/30s 代理核验超时对齐、`#/varlighter/scalp` 页签与 `GET /api/varlighter/scalp` 只读脱敏及 MCP `view=scalp`）。原开发与第 1–4 轮独立只读 R3 审查基于 `5f8f1ae`（`v0.153.0`），随后变基至最新 `origin/main` `39baa12`（`v0.156.0`，顺延文档章节为 [dexspread.md](../dexspread.md) 第 45 节）并由独立只读复核子代理完成交集语义审查；目标版本 `v0.157.0`，回滚版本 `v0.156.0`（未修改 SQLite 表结构，保留已有配置与持仓表兼容，**回滚前必须先关闭剥头皮开关并平清/结清全部活跃单腿持仓**）。

范围（相对 `39baa12` / `origin/main`，`886218c`）：

- 后端与工具：`src/varlighter/{scalp,scalp-live,engine,live,views}.ts`、`src/dex/{host,ipc,protocol}.ts`、`src/http.ts`、`src/read-token.ts`、`tools/mcp/readonly.ts`
- 前端与样式：`web/src/varlighter/{VarLighterScalp,VarLighterLive,VarLighterDetail,VarLighterPage,VarLighterArb}.tsx`、`web/src/varlighter/{varlighter-scalp-form,varlighter-form}.ts`、`web/src/varlighter/varlighter.css`、`web/src/route-parse.ts`
- 预览、单测与文档：`scripts/dev-varlighter.ts`、`test/{dex-scalp-live,dex-service,mcp-readonly,read-token}.test.ts`、`web/test/{varlighter-scalp-form,varlighter-form}.test.mjs`、[dexspread.md](../dexspread.md) 第 45 节、[frontend.md](../frontend.md)、[mcp.md](../mcp.md)、[live-results.md](../live-results.md)、本审查记录

五次独立只读审查（每轮新开上下文隔离的只读 `research` 子代理；第 4 轮与变基后复核均以 **`0 P0 / 0 P1`** 通过 R3 合并门槛）：

1. **第 1 轮（原基线 `5f8f1ae..dff83ab` 双路后端 / 前端全量审查）**：后端检出 `2 P0 / 2 P1 / 4 P2 / 1 P3`，前端/测试检出 `4 P1 / 3 P2`（未过门槛）。
2. **第 2 轮（`dff83ab..298ae80` 增量复审）**：确认第 1 轮全部 P0/P1/P2 已关闭；检出跨层 1 项 P1（`src/dex/ipc.ts` 写超时仍为 10s，短于 20s 代理校验）、`dismiss` 503 副作用与表格栅格 2 项 P2 + P3 细节。
3. **第 3 轮（`298ae80..cf4eba5` 增量复审）**：确认 IPC `25_000 ms`、`dismiss` `{ abortOnSaveFail: true }`、`.vl-metrics` 与 `.vl-events` 布局已闭环；检出 `VarLighterLive`/`Detail`/`Page`/`Arb` 仍沿用 `15_000 ms` 默认请求超时的 P1 与 `deps.stopped()` 测试在 `drive()` 入口提前返回的 P2。
4. **第 4 轮（`cf4eba5..d607c97` 最终增量核验）**：确认 5 个代理核验写接口全部统一至 `VARLIGHTER_AGENT_CHECK_TIMEOUT_MS`（`30_000 ms`）、`closeNotSentTries` 先于 `persistActive()` 清零落盘、`.vl-search` 优先级提升与非平凡测试均已修妥，结论 **`PASS（0 P0 / 0 P1 / 0 代码 P2）`**。
5. **变基复核（`39baa12..886218c` 合并交集与跨模块协同核验）**：确认合入 `v0.154.0`（飞书告警）、`v0.155.0`（模块开关）与 `v0.156.0`（DEX 防倒亏回归平仓）后无任何丢块或语义冲突，`scalpLive` 告警接入 `dex-live` 分类且互斥/共享账本协同完整，结论 **`PASS（0 P0 / 0 P1 / 0 代码 P2 / 3 非阻塞 P3）`**。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 后端 P0-1 | `selfCommittedSince` 把尚未发出成交的开仓草稿与真实占资重复计入，误抬可用保证金拦截或偏离实际账本 | **已修**：改为按待确认/持仓真实已占保证金口径核算，并补入多引擎测试 |
| R1 后端 P0-2 | `orders.ts` 返回 `done(0, '没有发出：...')` 未置 `beforeSendFailed` 回滚且误触发 `onOrderSent` 写入 | **已修**：`scalp-live.ts` `sendOrder` 对 `'没有发出：'` 走 `abortUnsent` 统一回滚并阻止写入关联事件 |
| R1 后端 P1-1 | `persistState` 在局部写盘失败后无差别清空全局 `saveDirty`，导致未落盘的 `history`/`summary` 在进程退出后丢失 | **已修**：按传入脏键集合与独立重试标记维护 `dirtyKeys`，并补 `resume()` 恢复后重放持久化测试 |
| R1 后端 P1-2 | `manualClose`/`dismiss`/`resume` 遇写库 `503` 未回滚内存态；`engine.ts` `updateSettings` 缺 `scalpActiveKeys()` 且新订阅会驱逐剥头皮 `l2Book` | **已修**：三大手工写操作事务失败抛 `503` 并复原内存；`updateSettings` 纳入剥头皮活跃键；扩展 `pair_busy` 409 与路由单测 |
| R1 后端 P2 (4) / P3 (1) | 各辅助限额边界、`orders` 记录裁剪、`bindingProblem` 与日志细节 | **已修**：在 `298ae80` 全部闭环并补齐单测 |
| R1 前端 P1-1 | 草稿含隐藏孤儿配对导致保存触发 `400` | **已修**：展示孤儿配对卸载入口与明确错误归属 |
| R1 前端 P1-2 | `flip` 订单在遥测与 React `key` 中触发 `clientId` 重复报错 | **已修**：去重遥测序列号并在组件 key 带 `seq`/索引 |
| R1 前端 P1-3 | `scalp/config` 前端 `15s` 超时短于后端 `20s`、`writeBusyRef` 与异步刷新竞态、`mergeServerIntoDraft` 未同步 `candidates` | **已修**：`scalp/config` 提至 `30s`、`Promise.all` 刷新纳入写锁与修正表单状态同步 |
| R1 前端 P1-4 | `handleResume` 在 `halt` 状态缺危险确认框、弹窗后未复核 `positionsRef`、`accountHash` 外露风险 | **已修**：`halt` 恢复加危险确认框与弹窗后现状复核，隐藏内部哈希并补 `read-token` 脱敏覆盖 |
| R2 P1 (跨层超时) | `src/dex/ipc.ts` `pageTimeoutMs` 对 `scalp/config`/`pair-mode`/`live/*` 仍用 `10s` `DEX_READ_TIMEOUT_MS`，短于后端 `20s` `startAgentCheck` | **已修**：`protocol.ts` 新增 `DEX_AGENT_CHECK_TIMEOUT_MS = 25_000`，`ipc.ts` `pageTimeoutMs` 按 `DEX_AGENT_CHECK_PATHS` 返回 `25_000`，补 `dex-service.test.ts` 断言 |
| R2 P2 (`dismiss` 503) | `dismiss()` 在 `503` 回滚前调用 `recordClosed` 会先发事件、告警与 `onFinished` 回调 | **已修**：`recordClosed` 增加 `{ abortOnSaveFail?: boolean }`，`dismiss()` 开启并在写盘失败后立即退出再恢复状态与脏标 |
| R2 P2 (页面排版) | `VarLighterScalp.tsx` 使用未定义的 `.vl-cards`、`tone="flat"` 与 3 子元素 `.vl-events li` 错位 | **已修**：统一改回 `.vl-metrics`、`tone=""`、`<span>` 合包事件内容与 `<small className="vl-live-note">`，`cf4eba5` 重拍浏览器双视口复验确认 4 列/2×2 栅格正常 |
| R3 P1 (其余页面超时) | `VarLighterLive`/`Detail`/`Page`/`Arb` 调用 `live/settings`、`live/keys`、`pair-mode`、`arb/config` 时仍继承 `15s` 默认 `timeoutMs`，造成客户端先报错而后端仍提交 | **已修**：`varlighter-form.ts` 导出统一常量 `VARLIGHTER_AGENT_CHECK_TIMEOUT_MS = 30_000` 并接入 5 个页面全部对应调用 |
| R3 P2 (`deps.stopped()` 用例) | `test/dex-scalp-live.test.ts` 原先在 `drive()` 前置 `stopped=true` 导致提前返回，未能实测 `sendCloseOrder` 与 `closeNotSentTries` 重置 | **已修**：改为 `placeQueue` 在途触发 `stopped = true` 并校验 `placeQueue.length === 0`，同时覆盖增量、清零、重载持久化与 `dismiss` `exitQty > 0` 回滚 |
| R4 / 变基 P3 (非阻塞) | 1) `scalp-live.ts:606` 同 `pairKey` 多次自动暂停仅发一次 `notifyOnce` 且重启不重放既有卡仓告警；2) `engine.ts:3982` 将 `scalp` 告警排在 `live` 之前（均共享前 20 条上送）；3) `Orphans` 行仍按 `state === 'open'` 判断（`e9d2401` 既定） | **已知保留（登记）**：均为低频观测体验细节，不影响资金、状态一致性或核心风控，保留当前已验证实现 |

独立审查确认无误的核心资金与权限边界：

- **写权限与请求隔离**：`/api/varlighter/scalp/{config,close,dismiss,resume}` 全部在会话鉴权及写保护之下，不加入 `src/read-token.ts`；只读 `GET /api/varlighter/scalp` 归入 `portfolio` 范围并经 `read-redact` 脱敏（[read-token.test.ts](../test/read-token.test.ts) 与 [mcp-readonly.test.ts](../test/mcp-readonly.test.ts) 锁定）。
- **跨模块不重不漏**：`SCALP_CLIENT_ID_BASE = 2^45..2^46-1` 隔离委托号；`assertNoScalpConflictForLive` 与 `scalpConfig` 确保同一 Entropy 合约单活；`liveTrader` 与 `scalpTrader` 各自统计自持与注入 `otherExpectedEntropy` / `otherCommittedEntropy`，含 `unifiedAccount` 协同计提。
- **超时单调递增与事务兜底**：`20s` (`engine.ts`) < `25s` (`src/dex/ipc.ts`) < `30s` (`varlighter-form.ts`) < `150s` (`src/dex/server.ts`) < `180s` (`src/control/main.ts`)；关键写盘异常遵循 `503` 回滚策略且停服中不推高失败重试次数。

已运行：

- 最终代码与文档版本运行（基于 `origin/main` `39baa12` 变基后）：
  - `pnpm check`：`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，0 错误通过。
  - `pnpm build:web`：Vite 8.2.2 构建通过（`2170` modules，`574 ms`）。
  - `node deploy/component-digests.mjs .`：通过组件清单与摘要校验（校验后已清除根目录临时 `.*-sha256` 文件）。
  - 13 组 DEX / 前端 / MCP / 飞书与导航单测（`test/dex-scalp-live.test.ts`、`test/dex-scalp.test.ts`、`test/mcp-readonly.test.ts`、`web/test/varlighter-scalp-form.test.mjs`、`web/test/varlighter-form.test.mjs`、`test/dex-live.test.ts`、`test/dex-orders.test.ts`、`test/dex-order-bench.test.ts`、`test/dex-arb-adaptive.test.ts`、`test/dex-service.test.ts`、`test/dex-spread-hotpath.test.ts`、`test/feishu-alerts.test.ts`、`test/workspace-nav.test.ts`）：`256` 项测试共 `253` 项通过、`3` 项在 Windows 按平台跳过（`dex-service` Linux 库锁用例）、`0` 失败。
  - `node --test --test-name-pattern='打码|白名单' test/read-token.test.ts`：`4/4` 通过。
- 浏览器验收（本地替身服务 `node scripts/dev-varlighter.ts --port 4742/4743/4744`，在 `cf4eba5` 版执行双视口 `1280×900` 与 `390×844`）：
  - 覆盖 `#/varlighter/scalp` 汇总 `.vl-metrics`（桌面 4 列/移动 2×2）、5 套调优预设一键应用、分标的独立编辑、去重成交遥测 `"共 3 笔"`（`16.3 / 16.3`）、`.vl-events li` 单行排版、`halt` / `DISMISS` 交互与实时 `'自定义'` 徽标；零内联 `style=`、零 console/pageerror/CSP 错误、零整页横向溢出。后续在 `d607c97` 仅调整请求 `timeoutMs: 30_000` 常量与 `.vl-search` 选择器权重并在 `886218c` 合入 `e9d2401`，未再重开浏览器截图（由 `pnpm check`、`pnpm build:web` 与表单/组件测试覆盖）。

未运行与限制：

- 本机 Windows 上不通过的 POSIX/Linux 特性：`test/dex-service.test.ts` 第 147、174、187 行共 3 项 Linux SQLite 库锁用例在 Windows 按平台跳过；`test/read-token.test.ts:266` 的 POSIX `0o600` 权限断言在 Windows NTFS 不可用（已在本机通过 `--test-name-pattern="打码|白名单"` 验证白名单与打码部分）。完整 `pnpm test`、`deploy/test-install.sh` 与 Linux `systemd` 验收交由 GitHub Actions `ci.yml` 在 Ubuntu runner 上验证。
- 线上真实账户启动 Entropy 单边剥头皮实盘、700ms 延迟实测偏差、`flip` 部分成交与统一账户停机门槛（已登记至 [live-results.md](../live-results.md)）。
