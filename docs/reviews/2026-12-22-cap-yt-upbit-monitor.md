# CAP 主力充币进度、待充库存与 Upbit 盘面监控审查记录

2026-12-22，R2。功能基线 `77d6eeaf..5193077a`，三轮修复增量 `5193077a..7446b5c0`、`7446b5c0..16b15a3d`、`16b15a3d..38fd7ffd`。模块行为、口径与持久化见 [cap-yt.md](../cap-yt.md#cap-主力充币进度待充库存与-upbit-盘面监控2026-12-22r2回滚版本-v03525)，回归覆盖见 [cap-yt-dump.test.ts](../../test/cap-yt-dump.test.ts) 与 [cap-yt.test.mjs](../../web/browser/cap-yt.test.mjs)。

## 范围与风险边界

- 在 `#/cap-yt` 新增第 5 个子路由 `#/cap-yt/dump`（「主力与盘面」），补齐 Upbit `KRW-CAP` / `KRW-USDT` 公开行情、11 钱包链上 `$CAP`/ETH 余额、有界增量 `Transfer` 日志扫描、两跳新通道归因与 8 类（9 项配置字段）飞书告警。
- 严格只读监控与告警增量：不涉及实盘下单、不触碰私钥与凭据、不改 `config.json` / `secrets.json` / `executor-live.sqlite` / `asset.sqlite` / `install.sh` / systemd、不改 SQLite 表结构（复用 `cap_yt_alert_state` 与 `cap_yt_alert_config`）。
- 服务端追踪注册表 `src/cap-yt/dump-registry.ts` 与前端彻底隔离；API、只读令牌投影、SQLite、前端产物与飞书卡片零完整 42 位追踪地址或 64 位交易哈希泄露。
- 回滚目标为已核实正式版附件齐全的 **`v0.352.5`**（基线提交 `77d6eeaf`）；旧版通过 `allowUnknown: true` 忽略新增告警配置字段，无需迁移。

## 独立审查与修复闭环

### 第一轮独立审查（`77d6eeaf..5193077a` → 修复提交 `7446b5c0`）

隔离作者上下文独立只读审查，发现 **0 项 P0、6 项 P1、5 项 P2（4 代码 + 1 文档）、3 项 P3**。全部代码问题均在 `7446b5c0` 修复并补齐失败路径回归测试：

| 等级 | 问题摘要 | 修复与验证 |
| --- | --- | --- |
| P1 | 单钱包读取失败回填旧缓存；RPC 陈旧过期后前端与模型仍展示过期余额/待充库存 | `syncOnchainWallets` 移除旧值回填并在 `!rpcOk` 清空缓存；`expireDumpMonitorAt` 增加 `rpcOk` 参数并在全仓 3 处调用方同步过期清空。覆盖单钱包失败、RPC 过期清空与前端 `capYtDisplayAt` 测试 |
| P1 | 超过 7,200 块断层跳扫后 `ledger.gapBlocks > 0` 永久锁死 60 分钟 `dump_multi_wallet_split` 恢复重武装 | 新增持久化 `splitWindowIncompleteUntil`，将 60 分钟窗口完整性与历史账本缺口解耦。覆盖断层跳扫跨 65 分钟触发→恢复→再触发测试 |
| P1 | 缺区块时间事件以轮询时刻 `at` 混入 60 分钟 `splitWindow` 导致历史补扫误触发多钱包拆分 | 缺区块时间事件保持 `at: null`、禁止入窗并置 60 分钟缺口；两跳缺时间改走区块跨度匹配。覆盖 3 仓缺时间不误报回归 |
| P1 | 两跳分批归集首次即删空候选余额；多钱包合并归集复用同一 `eventId` 被去重吞并 | 改为 FIFO 按剩余量扣减保留余量，合并归集生成 `:1` 等确定性子 `eventId` 并放宽 `SAFE_EVENT_ID_RE`。覆盖分批与合并归集测试 |
| P1 | 30 分钟冷却期内上调 `dumpUpbitRoundTotalMinCap` 新里程碑，旧冷却态吞掉新档位告警 | `alerts.ts` `save()` 检测到上调阈值时清空 `lastTriggeredAt` 与入队重试态并立即重武装。覆盖冷却期内上调阈值 5 分钟触发测试 |
| P1 | 新外部地址直充 8 条已知 Upbit 充值通道被过滤丢弃 | `isCapDumpRelevantPair` 与入账逻辑放行非 Upbit 冷热钱包直充已知通道并按 `ext:<tag>` 记入账本与拆分窗。覆盖外部直充记账回归 |
| P2 | 买盘骤降告警旧 15 分钟峰值滑出 `<$20k` 后返回 `null` 导致无法恢复重武装 | `peak15m < $20k` 时输出 `value: 0`，正常触发恢复重武装。覆盖旧峰滑出恢复测试 |
| P2 | Upbit 慢响应 `fetchedAt` 锚定在返回后；市场价格窗混拼不同交易所报价与时钟 | `fetchUpbitCapMarket` 锚定请求开始时刻 `t0`，`feed.ts` 取 `Math.min(fetchedAt, exchangeTimestamp)`；`evaluateMarket` 改为固定优先级价格源与真实源时间戳单调追加。覆盖 `fetchedAt` 锚定单测 |
| P2 | 3 个 `meta:cap_dump_*` 写库失败静默丢状态、重启丢待发单笔事件告警、切开关缺扫块代次、`upbit_hot_in` 重复计入新通道 | `persistRuleState` 失败返回 `false` 保留脏标重试；新增有界脱敏 `pendingEventAlerts`（上限 20、24h TTL）支持跨重启补发；切换扫描开关递增 `dumpScanEpoch`；`upbit_hot_in` 排除已发现新通道。覆盖跨重启补发与去重测试 |
| P2 | Upbit 离线且 Bybit 过期时未切换 Gate 估值；放量期 40 块日志超限易卡死 | `capYtDisplayAt` 对比 `origDumpRefPriceUsd !== dumpRefPriceUsd` 切换重算；`fetchCapTransfers` 在预算内自动二分缩小块跨度。覆盖前端切换估值与 40 块日志二分测试 |
| P2 | 模块文档与独立审查记录待回填 | 本文与 [cap-yt.md](../cap-yt.md) 统一补齐 |
| P3 | 页签异常态文案、Bybit 充值地址泄露核验、空余额单元格区分等待/断源/失败 | 分别在 `CapYtPage.tsx`、`test/cap-yt-dump.test.ts` 与 `CapYtDumpPanel.tsx` 补齐 |

### 第二轮增量复审（`5193077a..7446b5c0` → 修复提交 `16b15a3d`）

新开独立只读复审者确认首轮全部 6 项 P1、4 项代码 P2、3 项 P3 均已闭环（**P0=0、P1=0**），另指出 2 项代码 P2 与 1 项文案 P3，已在 `16b15a3d` 顺手修复并补测：

- **P2-A（`src/cap-yt/clients.ts`）**：收窄 `LOG_RANGE_LIMIT_RE` 并显式排除限流/配额报错（`LOG_RATE_LIMIT_RE`），防止限流触发日志二分放大；多 RPC 场景保留 HTTP 413、`ExchangeResponseError('response_limit')` 与块跨度超限且不误冷却健康主 RPC，避免被备用节点 502 掩盖，同时兼容 `fetchPtTransfers` / `fetchMorphoCreateMarkets` 多节点回退。
- **P2-B（`src/cap-yt/dump-alerts.ts`）**：`DumpPendingHopEntry` 增加向后兼容字段 `timeKnown?: boolean`，缺区块时间第 1 跳持久化后仍按区块跨度匹配更早历史时间的第 2 跳。
- **P3-A（`web/src/cap-yt/CapYtDumpPanel.tsx`）**：首轮即 RPC 失败（`at === null && error`）时准确展示「RPC 暂不可用」而非「等待采样」。
- **登记说明**：`persistRuleState` 写库脏标重试与 `dumpScanEpoch` 淘汰在途旧结果已走静态代码核验闭环，无独立额外单测断言，已在此登记。

### 第三轮增量复审（`7446b5c0..16b15a3d` → 修复提交 `38fd7ffd`）

新开独立只读复审者核验 `16b15a3d` 全部 4 个文件及 3 处 `requestRpcGetLogsChunk` 调用方，确认 `P2-A/P2-B/P3-A` 全部闭环（**P0=0、P1=0、P3=0**），仅指出 `LOG_RATE_LIMIT_RE` 中 `|429` 缺少词边界可能误伤带 `429` 区块号提示的超限报错（P2）。随即在 `38fd7ffd` 按建议收紧为 `|\b429\b` 并在 `test/cap-yt-dump.test.ts` 补入 `[0x1971426, 0x1971429]` 断言验证通过。最终残留 **P0=0、P1=0**，满足合入门槛。

## 执行边界与验收记录

- **Windows 原生检查（无 WSL，均在最终代码态下通过或无变化复用）**：
  - `pnpm build:web`：通过（532ms，含生产构建产物零 42 位追踪地址扫描）；
  - `pnpm check`：通过（0 TS 错误，5/5 架构与契约检查）；
  - `pnpm lint:ts`：通过（生产 1262 文件、测试 555 文件，0 违规）；
  - 后端与前端单测：`test/cap-yt-dump.test.ts`、`test/cap-yt-alerts.test.ts`、`test/cap-yt.test.ts`、`test/audit-defi-apyx-fixes.test.ts`、`test/read-token.test.ts`、`test/workspace-nav.test.ts`、`web/test/cap-yt-form.test.mjs`、`web/test/cap-yt-alerts-form.test.mjs`、`test/web.test.ts`（`parseRoute` 与构建产物分包）全部通过；
  - 无头浏览器验收：`node --test web/browser/cap-yt.test.mjs` 4/4 通过（覆盖桌面 `1280×800` 与移动端 `390×844` 全部 5 个页签、零横向溢出、生产严格 CSP 零内联样式、503 刷新降级、L089 表单防重入、15 项告警配置保存与零追踪地址泄露）。
- **未在本地执行项**：Windows 非特权环境下跳过的符号链接用例、Linux 全量 `pnpm test` 及签名发布制品，均由正式推送触发的 GitHub Actions 主线 CI（`ci.yml`）与发布工作流（`release.yml`）把关；未运行实盘 `probes/` 或真实外部节点压测。
