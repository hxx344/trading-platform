# CrossEx 开仓预计占用保证金审查

2026-12-21，R2。固定功能差异 `5b51b4d9..0a9b4fda`。涉及 `web/src/crossex/{CrossExPage,CrossExProgressPanel,CrossExMarket,OpeningMargin}.tsx`、`crossex-form.ts`、`crossex.css`、`src/crossex/pricing.ts` 的已有公式导出、表单与浏览器测试、[模块说明](../crossex.md)和[索引](../module-index.md)。回滚至 `v0.344.4`，无需迁移配置或账本。

## 结论

主线发布提交 `77d409ae` 加入资产模块修复后，`git range-diff` 确认本批三个提交补丁完全一致。正式提交中的首审区间为 `77d409ae..10fc53d9`，复审区间为 `10fc53d9..0d9da5cf`。同步后再次通过类型检查、静态检查、页面构建及「开仓挂单在途」「按金额分批折算」两项浏览器回归。

作者自审，隔离上下文独立只读首审，未发现 P0 或 P1。增量复核范围 `0a9b4fda..d7e2d575`。新的独立审查者确认以下两项 P2 已修复，未发现新增 P0、P1 或 P2。

- P2-1 同所、同标的、同方向的合约在两腿同名时难以区分。预计占用和限额表改为此时补充计价币。单测覆盖 Bybit BTC/USDT 与 BTC/USDC，并核对常规组合保留原简称。
- P2-2 预览及全仓保证金面板部分单位按照合约组合或固定 USD 显示，和实际定价口径不一致。新增浏览器断言在修复前复现 Gate 挂单模式下的含缓冲需求误标 USD。修复后按执行模式显示，覆盖 Gate 挂单 USDT 和 Binance 挂单 USD 的风险栏、后者的预览及新估算。金额计算和发送条件未变。

## Windows 原生验收

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。
- `node --test web/test/crossex-form.test.mjs test/crossex-pricing.test.ts test/web-css.test.ts` 修复后通过 82 项，覆盖已有仓位、不同杠杆、跨币种折算、数量取整、缺价、过期和账户异常。
- `node --test --test-name-pattern='开仓挂单在途|普通 Maker 无 RPI|按金额分批折算|替身账户分批开平|已有归属配对持仓' web/browser/crossex.test.mjs` 通过 5 项。基于生产构建与本机隔离替身，检查 1280 与 390 截图，无横向溢出或 CSP 报错。补充切换交易所、账户断源和预览锁定断言后重跑相关 2 项通过。修复两项 P2 后重跑上述 5 项通过。
- 在途挂单场景中，标记价均为 10 USDT，整笔 1,000 股、每批 200 股，Gate 25× 预计 407.5 USDT，Binance 20× 预计 507.5 USDT，合计 915 USDT。将草稿改成每腿 5,000 USDT 后，草稿合计 457.5 USDT，任务仍为 915 USDT。
- 未使用 WSL、真实交易所或实盘账户，未部署服务器。全量 Linux 验证交给正式提交对应的主线 CI。
