# Bitget 统一账户当前策略单与原生套利持仓读取

2026-12-31，R3，固定差异 `fc654dba..74bec27b`。原生套利与除息四腿共享交易前挂单检查。生产改动仅在 `src/live/bitget-uta.ts`，替身及回归在 `test/helpers/fake-bitget-koru.ts`、`test/live-bitget.test.ts`。同步[原生跨所](../native-spread.md#bitget-统一账户当前策略单2026-12-31r3)、[四腿](../exdiv-arb.md#bitget-统一账户r3回滚-v03760)、[执行器](../executor.md)、模块索引和 L093。

## 复现与独立审查

- P1 BG-UTA-PLANS。在 `7ee8141c` 引入的分页逻辑下，以 [Bitget 当前策略单](https://www.bitget.com/zh-CN/docs/catalog/trading/strategy-trading)成功响应中的空数组配合有效盘口和多仓，`src/native-spread/details.ts` 通过 `src/live/bitget.ts` 读取账户时复现「Bitget 持仓读取失败：Bitget 应答无法使用：统一账户分页不是对象」。四腿替身改回相同格式也使预览不能正常取得账户快照。截图未包含用户私有接口的原始应答。
- 策略单首查仅传 `category`，完整数组最多 2,000 条，逐条核实产品、合约和编号，按原规则关联目标合约。若首查返回分页对象则沿用有界翻页，续页不能换成数组。[普通挂单](https://www.bitget.com/zh-CN/docs/catalog/trading/order-management)、成交及账单继续要求分页对象。无效数据不作为无挂单或空仓依据。
- 自审及隔离作者上下文的独立只读审查，使用 Codex Security 核对固定差异与直接调用。原生快照保留 `plan-` 标识与空客户号，四腿通过 `src/exdiv-arb/bitget-koru/clients.ts` 将策略单列入冲突检查。未发现新增 P0、P1 或 P2，原 P1 已有失败复现与通过记录。下单、原号核对、账户绑定、凭据与权限未变。

## 验收与回滚

- Windows 原生 `pnpm check`、`pnpm quality:plan --risk R3`、`pnpm quality:test --risk R3 --browser` 通过。后者覆盖 16 个定向单测文件、Vite 生产构建及 2 项四腿浏览器验收。另跑 `node --test --test-concurrency=2 test/native-spread-details.test.ts test/native-spread.test.ts`，145 项全部通过。
- 修复前按官方格式读取的 3 个用例失败。修复后专项 5 项通过，覆盖 MAGMAUSDT 有仓无策略单、异常回包、签名、目标挂单在第 101 条、无效身份、超限、重复、游标与混合格式、持仓列表缺失。四腿引擎的真实杠杆预检回归仍拒绝普通及策略冲突委托，拒绝路径零发单。
- 全部使用隔离替身。未连接真实账户，未操作服务器。Linux 全量检查交给候选及正式 CI。回滚前暂停新增，按原号核清委托与持仓，再退回已发布的 [v0.430.5](https://github.com/hxx344/trading-platform/releases/tag/v0.430.5)。无需数据迁移，旧版收到策略单数组会重现故障。

~~~quality
{"reviewed":"74bec27b7bcbd63f9c47b655f6dc12886209443e","findings":[
  {"id":"BG-UTA-PLANS","severity":"P1","cause":"bitget-uta-strategy-order-response","file":"test/live-bitget.test.ts","title":"Bitget UTA 原生套利 MAGMAUSDT 空策略单数组仍显示实仓，异常回包不报空仓"}
]}
~~~
