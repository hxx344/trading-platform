# 除息套利 KORU 实物穿透只读监控与飞书提醒（R2）

2026-12-17，R2。首轮由独立只读审查者核对功能基线提交 `b3fdfb9a`（覆盖 `origin/main` 至首轮基线全量改动），二轮由另一独立只读审查者按增量复审规范核对修复提交 `b3fdfb9a..b151926a`、全仓直接调用方与对应测试。发布前同步 `v0.293.0`（`7ed28c19`）主线，`git range-diff` 确认两笔补丁完全一致（主线对应提交 `228a2825`、`94c999b8`）；另于分支 CI 排障中补入 1 行独立 R1 测试修复提交 `db76e9c4`（`web/browser/asset.test.mjs:563` 补齐 `READ_CACHE` 清空头）。复审关闭后无未结 P0、P1、P2 或 P3。回滚版本为 `v0.293.0`，步骤与兼容边界见 [除息套利说明](../exdiv-arb.md)。

## 文件范围

- 后端监控、日历、行情、存储与调度：`src/exdiv-arb/{koru-monitor,calendar,market-feed,store,types,executor,scheduler}.ts`、`src/service/feishu-alerts.ts`。
- 前端展示与替身：`web/src/{ExDivArbPage.tsx,exdiv-arb-form.ts,styles.css}`、`scripts/dev-exdiv-arb.ts`。
- 测试与文档：`test/exdiv-arb-{koru-monitor,executor}.test.ts`、`web/test/exdiv-arb-form.test.mjs`、`docs/{exdiv-arb,frontend}.md`；另附无关 CI 偶发失败测试修复 `web/browser/asset.test.mjs`。

## 独立审查与复审

首轮独立审查结论为 **0 P0 / 0 P1**、2 项 P2 与 1 项 P3；全部修复后经二轮增量复审确认闭环（0 P0 / 0 P1 / 0 P2 / 0 P3）。

| 定级 | 位置与问题 | 处理与复审验证 |
| --- | --- | --- |
| P2 | `src/exdiv-arb/koru-monitor.ts:152`：`Shares Outstanding` 正则对未加引号多列数字可能跨逗号拼接导致数值放大 | `94c999b8` 改为基于 `parseCsvCells` 的单格提取 + 合法千分位重组 `collectUnquotedThousands` + 严格正则 `parseStrictSharesNumber`，拒绝非法逗号分组；`test/exdiv-arb-koru-monitor.test.ts:139-168` 覆盖多列无引号、带引号、冒号同行及两类非法格式抛错，复审确认闭环。 |
| P2 | `src/exdiv-arb/scheduler.ts:60` 与 `koru-monitor.ts:428`：`koruLoop` 与 `koruFetcher` 冷却存在 1ms 边界竞态（L049），可能静默跳过整轮导致 5m/30m 刷新翻倍 | `94c999b8` 在 `executor.ts:662-664` 与 `scheduler.ts:63` 透传 `{ force: true }`，跳过冷却短路但保留 `inflight` 单飞去重与默认非强制冷却；核验全仓 4 处 `refreshKoruHoldings` 直接调用方均兼容，`test/exdiv-arb-koru-monitor.test.ts:485-534` 覆盖 1ms 边界、并发单飞与后续冷却，复审确认闭环。 |
| P3 | `test/exdiv-arb-koru-monitor.test.ts`：缺少调度器 `koruLoop` 失败退避多轮调度验证 | `94c999b8` 补充 `test/exdiv-arb-koru-monitor.test.ts:758-822`，覆盖 `lastError !== null` 与 `holdings === null` 两种失败态按 `koruFailureIntervalMs` 触发、`force: true` 透传及 `stop()` 干净退出，复审确认闭环。 |

纯观察边界核验：`KORU.csv` 仅持久化至 `meta.koru_holdings_cache`，绝不写回 `events.leg1.dividendUsd`（内置种子保持 `0`）或自动驱动实盘开仓；调仓核算严格要求双腿新鲜币安 `indexPrice`，绝不回退 `mid`/`markPrice`；`EXDIV_SCHEMA_VERSION` 保持 `1`，回滚至 `v0.293.0` 无需改库或配置。

## 验证

- Windows 原生：`pnpm check`（0 错误）、`pnpm build:web`（`818ms`）、`git diff --check` 通过；定向运行 `node --test` 覆盖 `exdiv-arb-{koru-monitor,executor,pricing}`、`any-signal`、`exdiv-arb-form`、`architecture`、`web-css` 全部通过；完整运行 `node --test web/browser/asset.test.mjs`（19/19 通过）。
- 浏览器双视口验收：在离线替身 `scripts/dev-exdiv-arb.ts`（`127.0.0.1:4742`）通过 Chrome 验证 `1280×800` 与 `390×844` 双视口，`KoruMonitorCard` 4 格指标与内置 `KORU/EWY` 观察行渲染正常，4 个页签切换正常，0 `console.error`、0 `pageerror`、0 CSP 违规、0 外域请求、0 内联 `[style]`、0 页面横向溢出。
- [分支 CI #49880355531](https://github.com/hxx344/trading-platform/actions/runs/49880355531)（`db76e9c4`）：Linux 上 `check`、`lint`、5 组 `install`、2 组 `watch`、3 组 `web-browser` 与 6 组 `test` 共 18 项全部通过。
- 未运行：真实 Direxion/Binance 生产接口、真实飞书通道推送与服务器实际升级部署。
