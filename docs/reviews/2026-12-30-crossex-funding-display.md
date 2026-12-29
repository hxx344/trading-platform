# CrossEx 的 OKX 费率与历史资金费账单

2026-12-30，R3。功能范围 `2ca93346..0dbeffa9`，回滚版本 [v0.421.0](https://github.com/hxx344/trading-platform/releases/tag/v0.421.0)。已核对该版 CI、发布运行和 9 个锁定附件。回退前暂停相关条件任务，核清原号、授权和实仓，保留配置与账本。

## 范围和证据

- 涉及 `src/crossex/{client,funding-history,market,service,types}.ts`，`web/src/crossex/{crossex-form.ts,CrossExInsights.tsx}`，相应的客户端、执行器、账单、组合、表单和收益测试，以及[模块说明](../crossex.md#配对历史资金费)和[索引](../module-index.md)。无交易指令、存储结构或安装变更。
- [OKX 费率计算](https://www.okx.com/zh-hans/help/perps-funding-fee-mechanism)使用分钟数据。公开报价中出现过费率时间落后 21.945 秒、标记价仍有效的情况。原页面 20 秒后同时隐藏费率和下次时间。修复后 OKX 采用后端已有的 120 秒上限，独立检查标记价、规格、结算点和已知周期。过期后不计下期估算，在仓累计值仍可显示。
- [Gate CrossEx 接口](https://www.gate.com/docs/developers/apiv4/en/crossex/)要求账户流水携带用户编号，历史持仓的该字段可选。用替身复现了混合币种、长编号、金额格式、历史持仓缺少同户凭证及临时读取失败。主流水按同户、同组合校验，补查失败仅保留已核小计，未核金额分列。截图里的通用错误未包含上游响应，无法确认该次具体触发条件。

## 审查与处置

1. 独立只读首审 `c1aa1fac..3462b3a2`（R2）。主线增加条件退出后，`git range-diff` 核对移至 `2ca93346..dddcf8f7` 仅有接口上下文改变，页面增量 `728d46b0` 对应 `91e0283a`，补丁一致。
2. 首审无 P0、P1。P2 两项均经独立增量复审 `dddcf8f7..91e0283a` 核销。历史持仓不全时仍须指出仅列已读部分，见 `CrossExInsights.tsx:65–66` 及浏览器断言。旧 KORU 持仓明细与报价卡共用 OKX 时效判断，见 `crossex-form.ts:1453–1455` 和 `crossex-form.test.mjs`。复审另核对两项单测和 672 组内存边界输入。
3. 新主线将账单用于连续负资金费条件退出，交叉影响按 R3 处理。隔离前的模拟退出用例表明，直接复用页面兼容解析会扩大交易可采信的流水范围。固定增量 `91e0283a..0dbeffa9`，与 `2ca93346` 的读取及直接调用路径对照核查。仅历史页面的服务端入口显式启用展示模式，条件退出从 HTTP 解析开始保留严格读取，原号、持仓归属、触发前复核和发单逻辑不变。
4. R3 独立只读审查未发现遗留 P0–P3。独立复跑 13 项客户端、分页与归属测试，同客户端并发查询与条件退出时，数字编号、冒号业务号和科学计数金额只供展示，异户双拒。断网时页面请求两次、退出请求一次，429 不补读。核对 `conditional-exit.ts:173–187` 与 `generic-exec.ts:1015–1043`，未改触发条件和复核间隔。

## 验证

Windows 原生，以下结果来自最终功能基线。

- `pnpm check`、`pnpm build:web`、`git diff --check` 通过。
- `node --test --test-concurrency=3` 运行 `test/crossex-{client,portfolio,multi-pair,pricing,funding-history}.test.ts` 和 `web/test/crossex-{form,insights}.test.mjs`，313 项通过。`node --test --test-name-pattern='资金费' test/crossex-execution.test.ts` 另 4 项通过。覆盖换绑、只读令牌、鉴权、限频、证据冲突和连接中断。条件退出拒绝仅展示入口兼容的记录，连接故障仅请求一次，原有合法样例仍可触发。
- Playwright 执行 `web/browser/crossex-{venues,pairs,insights}.test.mjs` 中 PEPE 导入、实仓、组合实收与分期明细、持仓风险与资金费 4 个场景，全部通过。覆盖 1280 和 390 像素宽度。页面增量后已查看截图。
- 隔离客户端模拟 30 天混合流水及 20 批 PEPE 成交，同期两腿 +0.0761 和 +0.0011 USDT 汇为已核 +0.0772 USDT。该测试不能据以确认实盘结算时的仓量。
- 未读取真实私有账单、未运行实盘或部署。Linux 和全量测试由发布提交对应的主线 CI 验证。

## 发布前浏览器校正（R1）

首次候选 `v0.421.1` 的 [Linux 浏览器检查](https://github.com/hxx344/trading-platform/actions/runs/52614733637/job/162813744323) 显示 OKX 费率和下次时间，但英文环境按月、日、年排列，与测试写死的年、月、日顺序不符。仅调整 `web/browser/crossex-pairs.test.mjs`，给两腿固定同一结算时刻，在浏览器内按当地格式核对完整日期和时间。Windows 原生 `pnpm check`、共用该替身的两项 PEPE 浏览器测试及单独指定 `en-US` 和 UTC 的导入用例通过。生产代码未变，复用上述功能审查与构建。保留原标签，新版重新验证主线 CI 和签名发布。
