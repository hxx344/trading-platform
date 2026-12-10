# 2026-12-11 Cap YT：Morpho 借贷池部署/放量、PT 大额买入与 APY 阈值飞书告警（R2）

- 方案与回滚：[docs/cap-yt.md](../cap-yt.md)，回滚版本 `v0.259.2`（基线提交 `af9886c0`）。
- 范围：`src/cap-yt/{contracts,model,alerts,clients,store,feed,http}.ts`、`src/service/{cap-yt,main}.ts`、`scripts/dev-cap-yt.ts`、`web/src/{CapYtPage.tsx,CapYtAlertsPanel.tsx,cap-yt-alerts-form.ts,styles.css}`、`test/{cap-yt,cap-yt-alerts}.test.ts`、`web/test/cap-yt-alerts-form.test.mjs`、`web/browser/cap-yt.test.mjs`、`docs/{cap-yt,feishu-alerts,frontend}.md`。

## 首轮独立审查（`research`，轻量档 `flash`）

范围：基线提交 `af9886c0..c5d2a288`。结论：P0、P1 为 0（隐私/鉴权红线、只读令牌 403、零 42 位地址/64 位哈希外泄、L089 脏草稿/乐观锁与严格 CSP 全部通过），发现 2 项 P2 与 3 项 P3：

| 级别 | 发现 | 处理 |
| --- | --- | --- |
| P2 | `src/cap-yt/alerts.ts:1269,1330` 飞书推送失败写入待重试队列（首次退避 `0ms`）后，若下一轮 2 块重叠重扫再次命中同 `txHash` / `marketId`，同轮会被扫描路径与 `flushPendingRetries` 双倍入队 | 已修：`recordPtScanResult` 与 `recordMorphoCreateResult` 分别排除 `pendingPtRetries.has(tx.txHash)` 与 `pendingNewMarketRetries.has(idLower)`，并在 `test/cap-yt-alerts.test.ts` 补“推送失败 + 2 块重叠重扫”单测 |
| P2 | `src/cap-yt/clients.ts` 新增 Multicall3 / GraphQL / `eth_getLogs` 解码缺 `fetchImpl` 替身单测；`test/cap-yt-alerts.test.ts` 与 `web/browser/cap-yt.test.mjs` 中 `fetchOnchainYt` 替身错写 `blockTimestampMs` / `morphoCoreMarket` | 已修：两处测试替身修正为 `blockTimestamp` / `morphoCore`；在 `test/cap-yt-alerts.test.ts` 补齐 `createCapYtClients` Multicall3 解码、GraphQL 合并与 429 冷却降级、120 块日志截断及 `CreateMarket` / `Transfer` ABI 解码单测 |
| P3 | `docs/cap-yt.md` 核心池 Oracle 短地址误写 `0x320C...7f99`（实际常量为 `0x113e…70f0`） | 已修：同步更正为 `0x113e…70f0` |
| P3 | `src/cap-yt/store.ts:307` `BEGIN IMMEDIATE` 位于 `try` 块外，遇 `SQLITE_BUSY` 会绕过 503 包装 | 已修：纳入 `try` 并按 `inTx` 仅在已开启事务时 `ROLLBACK` |
| P3 | `src/cap-yt/alerts.ts:516` `errorSummary` 未统一复用 `sanitizeCapYtError` | 已修：改为复用 `sanitizeCapYtError` |

## 复核与结论

所有 P2 与 P3 均已修复并补齐测试。

- **已运行**：`pnpm check`、`pnpm build:web`、`node --test test/cap-yt.test.ts test/cap-yt-alerts.test.ts web/test/cap-yt-form.test.mjs web/test/cap-yt-alerts-form.test.mjs test/read-token.test.ts test/read-view.test.ts test/executor-modules.test.ts` 与 `node --test web/browser/cap-yt.test.mjs`（无头 Chrome `1280×800` & `390×844`，生产严格 CSP）全部通过。
- **未运行**：生产服务器真实飞书 Webhook 外发与线上公网 RPC 长时间连续轮询（本地均通过替身接口与严格协议解码单测覆盖）。
- **结论**：满足 R2 合并与发布门槛（P0 = 0，P1 = 0，P2 = 0）。
