# 合约价差发现机会筛选审查

2027-01-02，R2。功能范围为 `c68c30ef..7693b919`，涉及 [合约价差](../monitor.md#合约价差的交易入口回本时间与多空交易所筛选2027-01-02r2)、模块索引、`web/src/monitor-perpetual/` 的排行、筛选、入口参数与偏好、`web/test/perpetual/` 和 `web/browser/monitor-loading-{scanner,spread,stability}.test.mjs`。可回滚至 [v0.439.8](https://github.com/hxx344/trading-platform/releases/tag/v0.439.8)，旧版忽略新增的本机筛选字段，无须服务端迁移。

## 审查结论

作者自审和隔离上下文的独立只读首审均已完成。P0、P1、P2、P3 各 0 项。审查者核对了固定差异、直接调用路径、测试断言及 `git diff --check`，未重复运行构建和测试。

- 行内按钮与筛选共用导入参数、合约身份和时效校验。原生与 CrossEx 模块各自判断，CrossEx 只读行情被排除，Variational 只走原生校验。筛选不发目录或交易请求，点击后仍重新检查并核对在售合约。没有更改执行、账户、权限或凭据。
- 回本上限按「回本 / 收益」未舍入小时数核算。已覆盖、临界值、超过上限、不回本、数据失效、缺少换算以及 Variational 仅有成本下限均有反例或通过用例。自定义非法值不放宽筛选。净价差和 ROC 维持原口径。
- 先筛全部候选，再补历史数据、聚合和分页。固定顺序、暂停、短名单、预览缓存和 30 天稳健条件按当前结果处理。偏好可恢复，链接只临时覆盖指定腿。

## 验收

- Windows 原生 `pnpm check`、`pnpm build:web`、`pnpm quality:plan`、`pnpm quality:test` 通过，定向 12 个文件、165 项。额外运行 `web/test/arb-desk-audit-20270102.test.ts` 的 Ranking imports 用例通过。
- `node --test --test-concurrency=2` 运行 `web/browser/monitor-loading-{ranking,scanner,spread,stability}.test.mjs` 共 40 项通过。另跑 `web/browser/list-filters.test.mjs` 的合约价差切页、刷新、链接和清空筛选两项通过。替身页面在 1280×800 和 390×844 宽度未见横向溢出或 CSP 报错，已核对两种截图。
- 未使用 WSL、真实交易所、账户或服务器。安装及 Linux 全量验证由候选和正式主线 CI 执行。

~~~quality
{"reviewed":"7693b919e43f73139e38af523f6dc42659bce7fd","findings":[]}
~~~
