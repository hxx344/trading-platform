# 行情监控的卡片与排行阅读顺序

2026-12-27，R2。作者自审，独立只读首审 `aa689bab..2c3f408f`，另一名审查者隔离复核增量 `2c3f408f..fce3df6a`。可回滚到 [v0.391.2](https://github.com/hxx344/trading-platform/releases/tag/v0.391.2)，已核对正式版及八份附件，无配置或数据迁移。

## 范围和结论

- [监控说明](../monitor.md)、`web/src/monitor-perpetual/` 下的 MonitorPerpetual、PerpetualShortlist、PerpetualStatusNotices、perpetual-shortlist、perpetual-ranking-order 和 use-perpetual-ranking-order。仅覆盖「发现机会」的资金费与价格套利。保留现有数据订阅、原始排序计算、有效期、深度核验上限与交易跳转约束。上次首页缓存使用实际排名。
- 核对了同币不同组合与换约、分组和分页、首行预览、详情暂停、计时清理及失效。固定的是位置，数值和入选资格依照当期数据重新判定。入选卡片不再合格时立即撤销。暂时缺失的组合恢复后按新候选处理。
- 两轮均无 P0、P1。首审 P2-1 指出跨页聚合、代表腿撤销与暂停恢复组合测试缺口。补测复现固定模式退出详情后第二页首行从 T020 换到 T021。增量提交分开处理详情暂停和排序重置，确认固定模式恢复时仅复用同一轮仍合格的位置。独立复审确认 P2-1 已关闭，无新增问题。

## 检查与限制

- Windows 原生 `pnpm check`、`pnpm build:web` 和 `git diff --check` 通过。定向执行 `node --test` 覆盖 `web/test/perpetual/` 下的 shortlist、scanner-sort、scanner-filters、truth-filters、funding-stability、scanner-data-feed、variational-funding，135 项通过。增量仅修改暂停处理与浏览器夹具，复用未变的单测结果。
- 用生产构建和替身行情执行 `node --test --test-concurrency=2`，覆盖 `web/browser/` 下以 `monitor-loading-` 开头的 ranking、scanner、spread、stability 四个测试文件，初轮 27 项、增量后 28 项全部通过。核查 1280 和 390 截图，无页面横向溢出或 CSP 违规。连续反超时费率先更新，15 秒后卡片和排行一起换位。固定模式下收藏不触发重排，立即重排后仍保持固定。
- 三所 24 币种共 144 个方向。移除第一页一个币种及第二页代表腿后剩 134 个方向。展开子行暂停时核对请求的多空腿，恢复后核对首行。另撤销用于登记的场所，在其余两方向待读时只显示 132 个匹配方向，读取成功回到 134。
- 未运行真实交易所、实盘服务、探针或服务器升级。Linux 全量回归和签名由正式发布流程执行。
