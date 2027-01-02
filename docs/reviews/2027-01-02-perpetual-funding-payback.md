# 合约价差分批回本审查

2027-01-02，R2。基线 `1b5e0f4c..40f589a6`，增量 `40f589a6..bf4c654a`。范围包括[合约价差分批挂吃回本](../monitor.md#合约价差分批挂吃回本)、模块索引、`src/vendor/perpetual-fees.ts` 的浏览器费率偏好、`web/src/monitor-perpetual/` 的估算与排行、筛选、详情、优先核对卡片和说明、`web/test/perpetual/`、`web/browser/monitor-loading-{spread,stability}.test.mjs`。回滚至 [v0.440.0](https://github.com/hxx344/trading-platform/releases/tag/v0.440.0)，旧版忽略浏览器 Maker 费率，恢复原有筛选口径，无需服务端迁移。

## 审查结论

作者自审后进行隔离上下文的独立只读首审。首审 P0 为零，P1、P2 各一项。

- **P1-1**　盘口为 9.998 / 10.002、8h 费差 0.02%、手续费 0.14% 时，浮点运算将 72 小时算成 72.00000000000534，错误排除在 3 天上限外。在 [filterOpportunities](../../web/src/monitor-perpetual/perpetual-opportunity-filters.ts) 只给分批上限保留相对 `1e-12` 且不超过 `1e-9` 小时的运算余量。[临界用例](../../web/test/perpetual/opportunity-filters.test.mjs) 修正前失败，修正后预设和自定义均保留等值、排除略超。
- **P2-1**　整笔核验标签明确为「后台通过」，详情单独提示当前盘口快照过期。[状态测试](../../web/test/perpetual/truth-filters.test.mjs) 验证快照经过 11 秒后详情过期且后台仍有效。未改后台核验期限和手动查盘门槛。

独立增量复审核对 `40f589a6..bf4c654a`、直接调用与回归断言。P1-1、P2-1 均已闭环，未发现新的阻断或待修问题。

- 开平保持同一挂单腿，两次 Maker 与两次 Taker 分别计费。核对方向、单腿等名义、跨币换汇、费率有效期、盘口偏斜与缺项。分批估算不读取整笔目标金额、盘口累计成交均价或整笔滑点预算。零费率可保存，默认 Maker 仅作为估算假设。
- 资金费模式按分批净值排序、按分批原始小时数筛选。整笔深度核验的不足和过期保持独立，手动核验、价格套利、独立 ROC 与交易入口不复用分批假设。Variational 无双边盘口，设上限时不匹配。没有新接口或实盘动作。

## 验收

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`pnpm quality:plan` 和 `pnpm quality:test` 通过，定向 243 项。补跑 `web/test/perpetual/{preferences-transfer,opportunity}.test.mjs` 与 `test/perpetual/{depth-verify,execution}.test.mjs` 共 36 项通过。
- 首轮网页打包多出一个资源，格式化和默认费率归入原有模块后生产资源为 256 个，沿用加载上限。替身 Chrome 运行 `node --test --test-concurrency=2` 覆盖 `web/browser/monitor-loading-{ranking,scanner,spread,stability}.test.mjs` 共 41 项通过。已核对 1280×800 与 390×844 截图，无页面横向溢出或 CSP 违规。手动校验从 20,000 改为 500 USDT 后分批回本不变。费率修改同步影响方向、估算和详情。51.2 小时的组合显示 2.1 天，上限 2.1 天时排除，3 天时保留。
- 增量修复后再次运行 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、机会筛选及深度单测 19 项、替身浏览器分批回本、2 万 U 整笔核验、筛选与 PEPE 4 项均通过。复用提示调整前运行的定向集和未受影响的首轮回归。
- 未使用 WSL、真实账户、真实行情或服务器。候选与正式发布的 Linux 验收由 GitHub Actions 执行。

~~~quality
{"reviewed":"bf4c654a4130daf7f74e9d5d660c30a8d4c38733","findings":[{"id":"P1-1","severity":"P1","cause":"funding-payback-floating-boundary","file":"web/test/perpetual/opportunity-filters.test.mjs","title":"分批回本恰好 72 小时通过 3 天上限，真实略超时排除"}]}
~~~
