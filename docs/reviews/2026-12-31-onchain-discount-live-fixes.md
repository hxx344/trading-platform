# 链上折价与超发监控实盘空值与排版修复（`onchainDiscount`）

2026-12-31，R2。首审 `259a81b4..1d68d156`，增量复审 `1d68d156..d3c5397a`（原样零冲突变基至 `origin/main` `79980e53`，对应 `3cbe54f5`、`fad91ccf`）。范围含 `src/onchain-discount/`、`web/src/onchain-discount/`、`test/onchain-discount-clients.test.ts`、`test/onchain-discount-store.test.ts`、`test/onchain-discount-feed.test.ts`、`web/test/onchain-discount-form.test.mjs`、`web/browser/onchain-discount.test.mjs` 以及 [onchain-discount.md](../onchain-discount.md)。

## 实盘根因与修复摘要

针对 `v0.431.0` 线上截图出现的大量 `—` 与筛选栏错位，共定位并修复 6 项实盘根因：

1. **`wTAO` 主网合约地址拼写修正与升级自愈**：`curated:1:wtao` 修正为 `0x77e06c9eccf2e797fd462a92b6d7642ef85b0a44`（原尾段 `9` 误写为 `5`）；`ensureCuratedTargets` 检测到精选合约换址时自动清理旧址残留 `snapshots`、`mint_events` 与 `alert_state`，并平滑吸收同地址冲突的 `custom`/`auto_top100` 记录。
2. **Solana 公共 RPC 禁用 `getTokenSupply` 改用 `getMultipleAccounts`**：`solana-rpc.publicnode.com` 对批量 `getTokenSupply` 返回 `-32602` 导致 `JitoSOL`/`mSOL`/`BNSOL` 供给失鲜并连带公允锚价为空；改为非批量 `getMultipleAccounts` + `decodeSplMintAccount`（82 字节 SPL Token / Token-2022 Mint 标准头解码），一次请求同时读取 Mint 供给与 Stake Pool 汇率。
3. **DexScreener 旧接口 30 对全局截断改用按链 `tokens/v1/{chain}` + GeckoTerminal 补漏**：旧全局接口跨链混查仅返回 30 对导致多币种被截断；改为按链分批调用 `tokens/v1/{chain}`，并对未命中或池深不足 `$10k` 的标的（如作为 `quoteToken` 的稳定币及长尾 LST 池）自动补跑 GeckoTerminal `tokens/multi?include=top_pools`（独立 429 冷却，且在 DexScreener 429 冷却期内持续承担报价兜底）。
4. **Top 100 合约目录限流防锁死**：新增 50 条主流 Top 100 链上合约内置目录 `BUILTIN_TOP100_PLATFORMS`（并排除已废弃 ERC-20 `binancecoin`），`coins/markets` 与 `coins/list` 分离缓存时效，目录拉取失败 3 分钟后自动重试而不锁死 30 分钟。
5. **筛选栏与表单排版隔离**：提高 `.od-page .od-filter-field`、`.aster-desk .aster-module .od-page .od-filter-field` 与移动端 `@media (max-width: 640px)` 特异性，消除全局 `.aster-module label > span { float: right }` 与 `height: 40px` 覆盖。
6. **主表冷启动与按需扫描状态语义化**：`1h / 24h 供给变化` 在基线积累期展示「采集基线中」并附当前「总供给」副行；`1h Mint / 池深` 按 `mintStatus` 展示「未触发」「Solana 仅供给」「扫描截断」「日志失败」替代裸 `—`。

## 审查

由隔离的独立只读审查者完成首轮审查（`259a81b4..1d68d156`），定位 0 项 P0、2 项 P1、2 项 P2 与 1 项 P3；全部 5 项在 `d3c5397a` 同步修复后，由全新的独立只读复审者核验 `1d68d156..d3c5397a`，确认全部闭环（P0 = 0、P1 = 0、P2 = 0、P3 = 1，满足合并门槛）。

| 级别 | 编号与发现 | 修复与回归断言 |
| --- | --- | --- |
| P1 | `OD-FIX-P1-1`：`fetchTopMarkets` 在仅做 `/coins/list` 目录重试时用 `clock()` 覆盖 `topCoinsCache.at`，导致 30m 市值缓存饥饿并使过期 CoinGecko 价格绕过 `cgFresh` | 拆分 `topCoinsCache` 为 `marketsAt` 与 `directoryAt`（仅 `/coins/markets` 成功推进 `marketsAt`）；`feed.ts` 区分 `cgUpdatedAt`（严格取 `marketsAt`）与 Top100 同步时钟。`test/onchain-discount-clients.test.ts` 与 `test/onchain-discount-feed.test.ts` 覆盖连续失败超 30m 与目录补拉时钟隔离。 |
| P1 | `OD-FIX-P1-2`：`ensureCuratedTargets` 换址未清理 `alert_state`，且若目标地址已被 `custom`/`auto_top100` 占用会抛 `UNIQUE(chain_id, token_address)` 导致启动存储初始化失败 | 换址前检查同地址冲突行，合并备注并清理冲突行及关联表，换址后同步删除 `alert_state`。`test/onchain-discount-store.test.ts` 覆盖 `custom`/`auto_top100` 冲突吸收与 `mint_events`/`alert_state` 清理。 |
| P2 | `OD-FIX-P2-1` / `OD-FIX-P2-2`：移动端 `@media(max-width:640px)` 特异性不足、筛选输入框未覆盖 40px、缺独立 `.od-warn` 及 `truncated` 被 `$0` 掩盖；Token-2022/空账户/非 SPL Owner/冷却隔离与移动端样式测试缺口 | 同步移动端选择器与控件高度特异性、补齐 `.od-warn` 与 `truncated` 优先展示，并补齐单测及 1280×800、390×844 浏览器计算样式断言。 |
| P3 | `OD-FIX-P3-1`：DexScreener 429 冷却期早退跳过 GeckoTerminal 兜底 | 冷却期仅跳过 DexScreener 批次，继续走 GeckoTerminal 回退且维持 `dexscreener` 健康态 `false`；单测覆盖。 |
| P3（登记保留） | `OD-FIX-P3-2`：`onchain-discount.css` 中 `.od-warn` 声明早于 `.od-token-meta`，仅当 `truncated` 且 `mintUsd1h > 0` 时副行文字沿用次色 | 不影响正确性及截断文案显示，留待后续页面样式微调一并调整。 |

## 验证与回滚

- Windows 原生执行 `node scripts/check.mjs`（0 TS 错误，15/15 架构守卫、3/3 契约守卫）、`node scripts/lint-ts.mjs`（1554 prod + 752 test，0 违规）、`pnpm build:web`（1.39s）、7 个模块单测共 37 项用例及 `web/browser/onchain-discount.test.mjs` 真实无头 Chrome 验收（3/3，含桌面 32px 对齐、弹窗/告警表单、截断警告与 390×844 移动端筛选栏）。
- 对 23 条内置精选标的进行了只读主网实测核验（20/20 EVM Multicall3 与 3/3 Solana `getMultipleAccounts` 供给及 LST 汇率、DexScreener `tokens/v1/{chain}` + GeckoTerminal 均返回真实有效数据）；未修改或部署服务器。
- Linux 完整单测与平台专项交由候选预验（`pnpm quality:preflight --dispatch`）与主线 CI 覆盖。
- 可回滚至已发布的 [v0.432.1](https://github.com/hxx344/trading-platform/releases/tag/v0.432.1)。本次仅变更只读监控采样与前端展示，未改动数据库表结构；回滚后独立库 `onchain-discount.sqlite` 完全兼容。

~~~quality
{
  "reviewed": "fad91ccfcf1a3ecfba3d654c43b0855054106773",
  "findings": [
    {
      "id": "OD-FIX-P1-1",
      "severity": "P1",
      "cause": "coingecko-directory-retry-fakes-markets-timestamp",
      "file": "test/onchain-discount-clients.test.ts",
      "title": "v0.432.2-P1-1: CoinGecko 目录重试失败绝不刷新 marketsAt 缓存时间戳，满 30 分钟后正常重拉 markets 且过期价不通过 cgFresh"
    },
    {
      "id": "OD-FIX-P1-2",
      "severity": "P1",
      "cause": "curated-address-migration-unique-conflict-and-stale-alert-state",
      "file": "test/onchain-discount-store.test.ts",
      "title": "v0.432.2-P1-2: ensureCuratedTargets 换址时清理 snapshots/mint_events/alert_state 并平滑吸收同地址 custom 与 auto_top100 冲突不崩溃"
    }
  ]
}
~~~
