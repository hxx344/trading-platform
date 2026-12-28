# 永续监控 6 项数据完备性与防限流补齐审查

2026-12-29。风险等级 R2（涉及只读行情采集、单边 OI 计算、后台深度校验与辅助订阅节流，不触及实盘下单、凭据边界与 SQLite 结构迁移）。回滚基线为已签名的 [v0.404.1](https://github.com/hxx344/trading-platform/releases/tag/v0.404.1)（`f4bd47c0`），未改动配置格式或数据库表结构，可直接回退至该版本。

## 范围和证据

- 覆盖区间 `f4bd47c0..1a98b95d`（3 笔功能与修复提交，共 33 个文件）：
  - `e8582d8d`：补齐 Lighter / rh-Lighter / Aster 单边 USD 持仓量并收窄三板块 `OI_UNSUPPORTED_VENUES` 至合成现货腿；补齐 `rh-Lighter` 与 `Entropy` 整点 `nextFundingAt`；收紧 10 所加密永续合约 `identityVerified` 失败关闭判定；补齐 Binance `USD1`（0.04%）与 Bybit 美股/ETF（0.055%）公开 Taker 费率；将 Lighter / rh-Lighter 接入 REST 后台自动深度校验；为 Lighter / rh-Lighter 新增节流隔离的辅助 `ticker/<id>` 分片一档量通道及防限流主机级退避。
  - `2f25fe2e`：修复首轮独立审查提出的全部 3 项 P1、6 项 P2 与 1 项 P3。
  - `1a98b95d`：补正二轮复审发现的 P1-1 失败路径测试假绿问题，并将两处 WS 协议错误码空值检查统一收紧为 `!= null`。
- 主要涉及文件：`src/monitor/perpetual-feed.ts`、`src/service/remote-monitor.ts`、`src/vendor/perpetual-{exchanges,additional-exchanges,collection-policy,contracts,curated,depth,fees,kraken,metrics-reader}.*`、`src/funding-arb/types.ts`、`web/src/monitor-perpetual/{perpetual-truth.ts,PerpetualScannerFilters.tsx,PerpetualToolbar.tsx}`、`web/src/monitor/FundingRanking.tsx`、`web/src/funding-arb/{FundingArbPage.tsx,FundingArbMultiLeg.tsx}`、新增 `test/perpetual/data-completeness.test.mjs` 及 8 份受影响单测/浏览器测试与模块文档（`docs/{monitor,frontend,funding-arb,module-index}.md`）。

## 独立只读审查

三轮审查均由独立只读子代理隔离作者上下文完成；首轮覆盖全量基线差异，二轮与三轮严格按增量复审规范仅核查本轮修复差异、直接调用方及失败路径测试证据。

| 轮次及范围 | 等级 | 发现和处理 |
| --- | --- | --- |
| 首轮 `f4bd47c0..e8582d8d`，修复于 `2f25fe2e` | P1 | ① 辅助 `ticker` 连接写盘口时抢占了主通道 `sides` 活度归属，导致辅助断线误伤主通道 `isBookLive` 且主通道断线未即时失活；改为辅助仅刷新主通道已有活度时间戳、不接管 `sides`，辅助断线仅清一档量，主通道断线即刻失效。② 多分片限流下，已在运行的其他辅助分片随后收到消息会清除 `auxHostBackoff`；新增连接级 `openedAt`，仅当 `now >= blockedUntil && openedAt >= blockedUntil` 才解除退避。③ 主网 `lighter` 的 `ticker` 以包外层 `timestamp` 优先于内层 `last_updated_at`，且冷快照仍置 1.5s `guardUntil`；统一主网与 `rh-lighter` 为内层 `last_updated_at` 优先，仅热更新推进报价时写入 `guardUntil`。 |
| 同上 | P2 | ① 单侧 `bidLag`/`askLag` 回退若仅剥离单边，可能与另一侧撤单交叉；改为任一侧滞后时原子剥离双边。② `remote-monitor` Aster 缓存上限由 800 提至 1200 并优先淘汰过期项。③ WS 协议错误格式化保留 `[code=<errCode>] ` 前缀，并在 `perpetual-feed` 记录 `rawDetail` 以确保 `20558` 等数字错误码触发限流退避。④ `auxHostBackoff` 过期重连保留各分片错峰间隔，避免多片同时重连。⑤ `bybitTakerMetadata` 在缺失 `symbolType` 字符串时返回 `null`，`rh-lighter` 加密校验额外要求 `multiplier` / `quote_multiplier` 为默认 `1`。⑥ `FundingArbPage` 与 `FundingArbMultiLeg` 勾选框可见文案同步为「无合约OI场所按24h量核验」。 |
| 同上 | P3 | `parseKrakenMessage` 补齐 `assetClass`、`identitySource`、`identityVerified` 字段透传。 |
| 二轮增量 `e8582d8d..2f25fe2e`，修复于 `1a98b95d` | P1（测试有效性）、P3 | 确认首轮 10 项生产修复全部闭环且无回归、无需升级深审；但指出 `test/perpetual/data-completeness.test.mjs` 中 P1-1 两处失败路径断言（Step 5 断线前隔着主通道帧、Step 6 断主通道前重连 `aux2` 未推新 BBO）存在假绿风险，并建议两处 `errCode !== undefined` 改为 `errCode != null`。已于 `1a98b95d` 补正断言与空值判断。 |
| 三轮增量 `2f25fe2e..1a98b95d` | 已通过 | 对 Step 5 与 Step 6 反事实推演成立（撤回 P1-1 生产修复时两处断言必败），`errCode != null` 对 `0`/字符串/`null`/`undefined` 无回归，无需升级深审。剩余 P0、P1、P2、P3 均为 0。 |

## 验证及限制

- **Windows 原生检查（未用 WSL）**：
  - `e8582d8d`：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`pnpm build:web`、21 份受影响单测（含 `test/perpetual/data-completeness.test.mjs`）、5 组受影响 Playwright 浏览器验收（`monitor-loading-stability`、`monitor-loading-scanner`、`monitor-loading-ranking`、`funding-arb`、`funding-arb-multi-leg`，含 1280×800 与 390×844）均通过。
  - `2f25fe2e`：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`pnpm build:web`、12 份受影响单测、`web/browser/funding-arb.test.mjs` 与 `web/browser/funding-arb-multi-leg.test.mjs` 均通过。
  - `1a98b95d`：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`node --test --test-reporter=dot test/perpetual/data-completeness.test.mjs test/perpetual/equity-units.test.mjs test/monitor-perpetual.test.ts` 与 `git diff --check` 均通过；因未改动 `web/`，复用 `2f25fe2e` 的构建与浏览器验收结果。
- **未运行与待观察项**：
  - 全量 `pnpm test`、全量浏览器分片与 Linux 平台专项验收交由主线 GitHub Actions CI 与发布门禁执行。
  - 未在实盘接口直接发起真实请求：Aster `fapi/v1/openInterest` + `premiumIndex` 线上字段/配额表现，以及 Lighter / rh-Lighter 辅助 `ticker/<id>` 分片线上订阅速率与限流触发频率，均以替身数据与失败路径测试验证（代码已内置降级回退、主机级 120s–300s 退避与错峰重连），上线后建议在服务器持续观察。
