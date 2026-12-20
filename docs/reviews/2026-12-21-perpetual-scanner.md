# 合约价差与资金费排行筛选审查

2026-12-21，R2。功能范围 `e7927264..f32b55de`。回滚至签名与附件已核对的正式版 `v0.344.2`，无需迁移数据库、配置或浏览器偏好。

## 范围与自审

- `web/src/monitor-perpetual/` 的批量请求、筛选订阅和当前页缓存。用实际 HTTP 正文解析核对 16 KiB 限制、目录校验与单项隔离。按登记对、所需字段和历史窗口跟踪告警，切换筛选或收到其他批次时核对清除范围。
- 同目录的监控面板、筛选、表格和状态提示。核对行情流、合约身份与上市时间变化后撤销旧值及迟到结果，筛选和排序已读取金额时复用该结果。候选按方向显示匹配、未达条件、待采集、缺失或过期。历史仍按组合计算。
- `web/test/perpetual/`、`web/browser/monitor-loading.test.mjs` 和[监控](../monitor.md)、[页面](../frontend.md)、[经验 L235](../../LESSONS.md#l235)。在[上次审查](2026-12-20-perpetual-warmup.md)补记逃逸缺陷。服务端读取限制、交易与权限边界未改。

## 独立只读审查

首审 `e7927264..ece8583b` 发现两项 P1、一项 P2。`6dfe1081` 逐项修复。

- P1。金额筛选只登记 AB、AC，若 A 下架会漏掉 BC。保留原始候选并从尚能覆盖 B、C 的组合补读。三所用例在单所失效、恢复时检查可用金额、告警与登记数量，浏览器检查两个方向都匹配。
- P1。AB 成功后，AC 限流、超时或响应缺少 A 时会覆盖已得到的 A。优先采用同轮独立返回的合约数据，三种失败均断言 AB 保持可用。
- P2。当前页 AB 已成功或待采集时，新增失败对 AZ 会覆盖未到期的 A 或随 AB 每三秒重试。只刷新到期的腿，能由其他组合覆盖时跳过退避中的 AZ。两种状态均验证请求次数和移除 AZ 后的告警。

增量复核 `ece8583b..6dfe1081` 核对上述用例，另发现首项在四所中有两所同时失效时仍可复现。A、C 失效后，失败的备选对会使 BD 被误判为已覆盖。`f32b55de` 保留失败对的重试时间，仅由可用备选对计入覆盖。四所回归检查 B、D 可用、重复选择无新增请求、30 秒仅刷新健康对、60 秒恢复后缩回两对。

第三名独立审查者复核 `6dfe1081..f32b55de`，复跑 6 项相关测试，并回放全健康、单失效、双失效与全失效四种情形。补读上限为原候选对数，健康对能补齐，恢复后登记收敛。未遗留 P0、P1、P2。

## Windows 原生验证

最终功能提交通过 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 132 项定向测试。各次提交检查 `git diff --cached --check`。另复用已通过的 54 项资金费稳定度、优先核对、轮询与质量缓存相关测试。

```powershell
node --test --test-reporter=spec web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/scanner-filters.test.mjs web/test/perpetual/scanner-sort.test.mjs web/test/perpetual/shortlist.test.mjs web/test/perpetual/market-metrics-feed.test.mjs web/test/perpetual/funding-history-feed.test.mjs test/perpetual/scanner-data.test.mjs test/monitor-perpetual-metrics.test.ts test/monitor-perpetual-funding.test.ts
node --test --test-reporter=spec web/test/perpetual/variational-funding.test.mjs web/test/perpetual/funding-stability.test.mjs web/test/perpetual/opportunity.test.mjs web/test/perpetual/polling.test.mjs web/test/perpetual/quality-feed.test.mjs web/test/perpetual/quality-cache.test.mjs
node --test --test-reporter=spec --test-name-pattern="满批筛选|一对目录|三所金额|合约价差切回" web/browser/monitor-loading.test.mjs
```

Chrome 使用生产构建与本地替身。最终增量的 5 项包括 1280 和 390 宽度满批筛选、清空、换代、单对失效、三所补读和切回。其余 8 项合约场景复用上轮结果，六个行情页签切换复用功能基线结果。检查无横向溢出、脚本错误或内容安全策略报错。

离线回放与截图同规模的模拟数据，11 个场所、13,342 个方向共登记 730 对。原先首轮 25 批中 24 批返回 413。修复后最大正文 4,034 字节，首轮 25 批均成功。推进 60 秒共 75 批均成功，全部满足模拟条件的方向均匹配。另枚举五所的 1,023 种非空候选集与 31 种非空失效集，共 31,713 种，未见漏掉健康组合或登记反复切换。

未接真实交易所、账户或用户服务器。Linux 全量测试与签名发布由最终版本提交的主线 CI 和发布工作流核验。
