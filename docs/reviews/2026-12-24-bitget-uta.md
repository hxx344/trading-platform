# Bitget 交易账户与除息四腿支持统一账户

2026-12-24，R3。基线 `33e14715..f57fae9b`，修复 `f57fae9b..17811684` 和 `17811684..3307ba49`。回滚目标 [v0.376.0](https://github.com/hxx344/trading-platform/releases/tag/v0.376.0) 已核实为带签名附件的正式版。先停新任务，按原号核清在途、仓位和残腿，备份数据并解除 UTA 绑定。旧版本只支持经典账户。未改库表。

## 影响范围

- [原生跨所](../native-spread.md) 的交易账户页、`src/live/bitget{,-account,-signing,-uta}.ts`、服务接线 `src/service/domain-assembly.ts`。以交易所明确的 40085 转查 V3，保存后固定类型，保持 UID、单向全仓、凭据版本与原号保护。旧账户文件默认经典。
- [除息四腿](../exdiv-arb.md) 的 `src/exdiv-arb/bitget-koru/{accounts,clients,engine,execution,market,order-runner,store,types}.ts`，覆盖独立录入与原生账户导入、保证金、挂单、原单和流水。四腿池原 JSON 增加可选 UTA 标志，旧记录保持经典。资产页只读账户未变。
- [资金费率](../funding-arb.md) 的 `web/src/funding-arb/funding-arb-portfolio.ts` 读取 Bitget 的 USDT 可用余额，保留现有预算时效。
- 原生和四腿两路隔离只读首审，另用 Codex Security 对固定基线做凭据路由、原号及持久化回归风险评估。其待确认的 POSIX 持久化由 [Linux 预验](https://github.com/hxx344/trading-platform/actions/runs/51522662186) 补齐。未调用云扫描。

## 首审与处理

| 等级 | 触发与影响 | 修复与证据 |
| --- | --- | --- |
| P0 | 外部客户订单号含连字符，或同时有逐仓等其他冲突时，先解析模式会掩盖同号异主，后续可能撤错单 | 原生按原始订单号先核归属，四腿遇同号异主停止自动撤余。`test/live-bitget.test.ts` 异单用例与 `test/exdiv-bitget-koru-engine.test.ts` 挂单用例 |
| P0 | 合约实际杠杆小于上限，按上限低估完整组合所需初始保证金 | 预览和持锁检查使用实际杠杆、最新分档中的较低值。10 倍账户可用 1000 美元不足以开整组时阻断 |
| P0 | 目标实仓为逐仓，可能错计全仓可减量 | `test/exdiv-bitget-koru-clients.test.ts` 覆盖合约设置为空但查到逐仓，拒用该快照 |
| P1 | 批前刷新公开盘口把 UTA 分档覆盖为经典档位 | 预览与每批都读取 V3。分档缺失、收紧或超出上限禁止增仓，测试收紧后零发单 |
| P1 | 同 UID 切换接口类型后沿用旧四腿绑定 | 账户池、绑定判断、预览与发送守卫都核对类型。模拟来源改变后不可用、恢复原类型后原号核清 |
| P1 | 中文合约影响无关标准合约核仓 | 保留原始合约名，按目标精确筛选，不扩大交易白名单。覆盖配置、普通及策略委托、实仓 |
| P1 | USDT 可用误作全账户可用，缺币种行时误标单币 | 单独返回币种余额，总可用留空。测试覆盖混合抵押和无 USDT 行 |
| P2 | 目标显式逐仓可覆盖专户，替身、成交续页和恢复证据不足 | 四腿保存及导入前核对目标合约，替身新增异单、逐仓、挂单、查无及恢复。短页带游标继续读，重复、失败保留待核 |
| 自审 | V3 多参数 GET 要求升序签名 | [签名规则](https://www.bitget.com/docs/uta/quick-start) 仅用于 V3，原生和四腿均有查询串断言 |

## 增量复核

两路首轮复核按 `f57fae9b..17811684` 核对修复、直接调用方和测试，确认上述首审问题已处理。另发现以下三处需要补齐，集中在 `3307ba49` 修复。

| 等级 | 触发与影响 | 修复与证据 |
| --- | --- | --- |
| P0 | 已受理挂单首次查单发现归属冲突，随后人工重核查无仍会撤单。修前测试实际得到 `canceled` | 四腿原单随 JSON 保存 `ownerConflict`，禁止撤余和查无归档，只有按原号核实成功后才解除。引擎测试覆盖查无、重启、HTTP 500 和再次查无，挂单保持 `live`。归属确认后才撤余，始终只有一单 |
| P1 | UTA 总可用留空时资金费率页漏掉 USDT 预算 | `nativeFundingView` 读取 Bitget 新鲜的 `usdt.available`。单测覆盖缺失、过期和经典账户。浏览器核对总权益 300、USDT 权益 94、预算 80 |
| P2 | 分档不连续、名义超过末档的测试缺口 | 四腿客户端覆盖档号跳跃和金额边界断档，引擎覆盖超过末档时阻断预览 |

第三轮按 `17811684..3307ba49` 独立只读复核。对新增的订单归属标记做高深度审查，核对自动结算、人工重核、原单 JSON 持久化和失败断言，同时核对预算消费端和分档测试。三项均闭环，P0、P1、P2 无遗留，准予合入。

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web` 通过。最终代码执行 `node --test web/browser/native-accounts.test.mjs web/browser/funding-arb-portfolio.test.mjs`，10 项通过，含 1280 和 390 下核实、保存、刷新、密钥清空、CSP、无横向溢出与资金预算。四腿页面复用 `node --test web/browser/exdiv-bitget-koru.test.mjs web/test/bitget-koru-form.test.mjs` 的 14 项结果，后续未修改四腿页面。
- `node --test test/live-bitget.test.ts test/exdiv-bitget-koru-*.test.ts test/l205-arbiter.test.ts test/native-spread-venues.test.ts web/test/native-venue-account.test.mjs web/test/funding-arb-portfolio.test.mjs` 通过 202 项，Windows 跳过 5 项 POSIX 文件权限用例。功能基线 Linux 手动预验通过。正式提交另经主线 CI 和签名门禁。
- 未连接真实交易所、未下实单、未操作服务器。实户待核验项目见 [真实账户核实清单](../live-results.md)。
