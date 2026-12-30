# Bitget 关联路径与统一账户交易核仓

2026-12-31，R3。基线 `4195fb37`（`v0.430.7`）。首审 `4195fb37..c87781c1`，两轮增量 `c87781c1..1e0c5f3f`、`1e0c5f3f..894e1623`。按固定差异自审和隔离作者上下文的独立只读审查，使用 Codex Security 核对本地交易边界。覆盖[原生跨所](../native-spread.md#bitget-统一账户交易核仓2026-12-31r3)、[除息四腿](../exdiv-arb.md#bitget-统一账户r3回滚-v03760)、模块索引与 L093。交易所的原始私有应答未知。

## 排查结果

上一版[当前策略单修正](2026-12-31-bitget-uta-plans.md)解决了「统一账户分页不是对象」。这次截图在分时开仓预览显示「持仓列表不是有效列表」。[当前仓位](https://www.bitget.com/zh-CN/docs/catalog/trading/position-management)的标准应答为 `data.list`。用[此前能复现同一错误的两种结构](2026-12-25-bitget-empty-positions.md)回放，原生全账户可以独立核实空仓，交易前账户快照、按合约查询与四腿却直接失败。未据截图推定用户为空仓。

从 `src/`、`web/src/` 的场所注册、Bitget 字样及实际接口地址追到读取和使用位置。按功能归并，只有原生连接器和四腿私有客户端读取这一持仓接口。下表是本次代码核查及替身测试范围，不能代替交易所在线联调。

| 业务入口 | 关键实现与检查 | 处理 |
| --- | --- | --- |
| 原生跨所、普通与分时开仓、发送前复查 | `src/live/bitget{,-uta,-positions}.ts`、`src/native-spread/details.ts`、`src/legs/executor.ts`、`web/src/native-spread` | 同一绑定下统一核仓。MAGMAUSDT 做多配 Bybit 做空，预览和执行分别检查挂单与持仓 |
| 指定合约、全账户、归属与风险 | `src/dual-leg/native-portfolio.ts`、`src/native-spread/adl-guard.ts`、`src/service/global-risk.ts`、海力士与资金费组合 | 在筛选合约前记录同一 USDT 类别的非空回报。目录慢返和外部查询不能让旧空仓覆盖新实仓。保留旧仓位与时间 |
| KORU 除息四腿 | `src/exdiv-arb/bitget-koru/{clients,engine,types,order-runner}.ts` | 原绑定独立校时。持仓后单独读资产，并行余额不作证明。复核锁内开仓、原号归档、只减、并发核查和双读交接 |
| 账户、签名、经典合约和订单 | `src/live/bitget-{account,signing,market}.ts`、`src/service/native-accounts-assembly.ts`、`src/security` | 核对[权限与 UID](https://www.bitget.com/zh-CN/docs/catalog/account/account-settings)、时钟、签名、账户保存与撤权。经典 V2 保留严格列表。普通挂单、策略单、委托、撤单、逐笔及资金流水保持各自解析和归属检查 |
| 资产连接与链上套利 | `src/asset/{sync,store,bitget-deposit-proof}.ts`、`src/asset/sources/bitget-deposit.ts`、`src/chain-arb/bitget*` | 资产模块的 Bitget 连接用于只读充值核验。检查账户权限、网络、收款标识、行情订阅与断线恢复，不从该连接读取交易仓位 |
| 盘口、合约、标记价、资金费与历史 | `src/monitor`、`src/vendor/perpetual-*`、`src/funding-arb`、`src/fundingbook` | 公共行情、深度、结算周期、历史翻页和缺失值走独立读取路径。未改变计价单位、采样和资金费计算 |
| 其他展示和消费方 | `src/{cap-yt,token-regime,var-screener,apyx}`、`src/service/analytics`、`web/src` 相关页面 | 检查行情引用、场所筛选、风控与账本消费、只读预览和执行权限分界。没有发现第三个直接读取该私有持仓接口的入口 |

## 证据和修复

- P1 BG-UTA-POS。仅在成功响应的 `data` 恰为 `{}` 或 `{list: null}` 时，补读同一绑定的[账户资产](https://www.bitget.com/legacy-docs/uta/account/Get-Account)。两次回报分别满足校时范围并且资产不早于持仓。持仓价值、初始和维持保证金、未实现盈亏均需明确为零。额外盈亏与保证金比例有反证也拒绝。常规空列表不补读，不把任意坏包转换为空仓。
- P1 BG-UTA-ORDERING、BG-UTA-READ、BG-UTA-CURSOR。原先按标的和执行核仓未向总览提供非空反证，替身可放过迟到空仓。挂单读取后换绑会多发一次旧凭据查询，空列表带续页游标也可能被接受。修复后签名前、回报到达和交付前重核凭据，取消、拒权、限频、过期、非零、持仓损坏与未读完均拒绝。已见非空结果先记录再筛选，保留时钟异常隔离和原始读取时间。
- 首审 P0 BG-UTA-HANDOFF 及同因 BG-UTA-RECOVERY。候选代码在持仓阶段提前复核，第二轮挂单尚未完成时，另一请求返回的实仓可能被忽略。首审版本用替身复现交接未拒绝。增量将复核保留到并发查询结束、整批交接事务前及原号归档前。延迟实仓、期间换绑和交接另一账户时原绑定变化均保留原账，正常双读可完成。未决订单缺乏有效证据时不归档。这是首审候选中的问题，未发布。
- 首审 P2。扩展四腿合法预览后锁内补读非零的失败用例，两组零发单、无在途任务。原生和四腿测试显式核对两笔 GET 的参数、空请求体、时间戳与签名。相关用例位于 `test/live-bitget.test.ts`、`test/exdiv-bitget-koru-{uta,orders}.test.ts`，替身位于 `test/helpers/fake-bitget-koru.ts`。
- 第一轮复审确认首审 P0 与 P2 闭环，另发现 P2 人工核查调用方在等待期间取消，单笔收尾预算仍允许按查无归档。替身修复前返回 `cleared`。最后一轮在查无归档前单独检查人工核查信号，取消后返回 `error`、保留原单、重置连续次数，不触发撤单。没有改变已授权查撤、逐笔核算及独立收尾预算。

第二轮独立增量复审确认人工核查取消问题已闭环，未发现新增 P0、P1、P2。上述核仓修复没有放宽持仓模式、未决委托、手动仓和同 UID 锁的限制。

## 验收与回滚

- Windows 原生 `pnpm quality:plan --risk R3`、`pnpm check`、`pnpm lint:ts`、`git diff --check` 通过。首审和第一轮修复后分别运行 `pnpm quality:test --risk R3 --browser`，包括定向的 16 个单测文件、Vite 构建与 4 个浏览器文件的 9 项验收。另跑 `web/browser/native-accounts.test.mjs` 的 Bitget 统一账户保存与刷新，1280 和 390 宽度均通过。
- 关联回归分组运行，37 个资产、充值、盘口、资金费率、链上套利和展示等测试文件共 653 项通过，另 17 个风控、组合、账本、采样与授权等文件共 281 项通过。两组按 `node --test --test-concurrency=3 --test-timeout=180000` 执行。另跑 `test/native-spread-details.test.ts` 与 `test/native-spread.test.ts`，145 项通过。不同检查集有重叠，不合并计算。
- 最后一轮只涉及四腿人工原单核查和对应测试，复用已通过的其他模块与浏览器验收。重跑 `pnpm check`、`pnpm lint:ts`、`node --test --test-timeout=180000 test/exdiv-bitget-koru-orders.test.ts`（34 项）、原生与四腿核仓、签名、交接、归档和取消专项（5 项），均通过。
- 所有业务请求使用替身和临时库。Windows 跳过 POSIX 文件权限用例，交给 Linux 候选和主线 CI 执行。没有读取真实账户、运行实盘探针、向交易所发单或部署服务器。回退前暂停新增，按原号核清在途委托及两腿、四腿持仓归属，保留未决记录，退回已签名的 [v0.430.7](https://github.com/hxx344/trading-platform/releases/tag/v0.430.7)。无需迁移，旧版交易核仓遇上述空结构会报错。

~~~quality
{
  "reviewed": "894e16236b7f5f368abf7d745abf2f1f7de73108",
  "findings": [
    {
      "id": "BG-UTA-POS",
      "severity": "P1",
      "cause": "bitget-uta-empty-position-proof",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget UTA 分时开仓预览复核无仓，策略单或非零保证金拦截且两腿零发单"
    },
    {
      "id": "BG-UTA-ORDERING",
      "severity": "P1",
      "cause": "bitget-uta-position-ordering",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget UTA 执行核仓不以跨入口迟到的空仓覆盖新实仓，拒绝失效绑定和取消"
    },
    {
      "id": "BG-UTA-READ",
      "severity": "P1",
      "cause": "bitget-uta-position-binding",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget UTA 旧绑定的迟到实仓不能替换新绑定记录，失效后不再签发持仓请求"
    },
    {
      "id": "BG-UTA-CURSOR",
      "severity": "P1",
      "cause": "bitget-uta-incomplete-positions",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget UTA 执行与指定标的核仓只接受后读资产明确核零，不能跳过策略挂单或按坏包放行"
    },
    {
      "id": "BG-UTA-HANDOFF",
      "severity": "P0",
      "cause": "bitget-uta-late-position-confirmation",
      "file": "test/exdiv-bitget-koru-uta.test.ts",
      "title": "Bitget UTA 四腿交接等待第二次挂单时收到实仓或换绑，保留原归属"
    },
    {
      "id": "BG-UTA-RECOVERY",
      "severity": "P0",
      "cause": "bitget-uta-late-position-confirmation",
      "file": "test/exdiv-bitget-koru-orders.test.ts",
      "title": "L039 Bitget UTA 查无归档前挂单尚未读完时空仓证据失效，保留原单待核"
    }
  ]
}
~~~
