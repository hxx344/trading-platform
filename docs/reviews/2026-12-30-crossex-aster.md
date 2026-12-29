# CrossEx Aster USDT 永续双腿交易

2026-12-30，R3。对应[模块说明](../crossex.md#aster-usdt-永续双腿交易2026-12-30r3)。回滚目标为 [v0.415.0](https://github.com/hxx344/trading-platform/releases/tag/v0.415.0)（`f8ab7236`，已核实正式版及九项附件）。退回前关闭自动操作，停止相关任务，逐组按原号核清委托、残腿和持仓。确认空仓后移除含 Aster 的空闲组合与收藏，保留账本。旧版只能查看 Aster 行情。

## 范围与审查方式

功能区间 `f8ab7236..dfbc19b8`，共 42 个文件。仅使用 Gate CrossEx 专户，保留同 UID 唯一写者、原号与意图落盘、只减及跨组持仓保护。未增加原生交易接口、凭据、划转或账本迁移。

- `src/crossex/` 的 types、pair、catalog、linear-books、aster-rules、book-spec、market、maker-market、limit-orders、client、guards、pair-pricing、generic-exec、service、pair-leverage、pair-leverage-command、rebalance、adl，以及 `src/service/rollback-rules.ts`。
- `web/src/crossex/` 的自定义组合、页面、盘口、账户、调仓卡、表单、订阅及操作确认。同步 CrossEx、监控和模块索引说明。
- `test/` 下的 Aster 替身与规则、Hyperliquid、books、client、portfolio-adl、r3-hardening、rollback-preview，`web/test/` 的入口和表单，`web/browser/` 的 crossex-fixture 和 crossex-venues。

两名独立审查者分别核对交易执行和入口。首审固定 `eb549886..dbd57830`。经用户确认，保留主线 v0.414.2 的刷新与恢复逻辑，撤查改查当前有效盘口，两份模块说明均保留。随后对齐 v0.415.0，功能基线为 `25137671`。两名独立审查者复核 `25137671..d4d992d8`（含 `61140acf`）及挂单冲突区。第三轮独立复核仅查 `d4d992d8..01ed0513` 的增量、直接调用及失败测试。

第三轮复核复现跨腿缓存恢复旧限额，停止发布并重新做独立只读规划。将来源判断从某条腿首次观察数据改到实际发起行情请求时。独立复核新增区间 `01ed0513..fa1834ef`，覆盖缓存合并、派生数据和 ADL 全仓约束。另对 `fa1834ef..dfbc19b8` 复核单腿读取及等待账户时对侧规则失效。

## 问题与处理

| 级别 | 发现 | 修复与验收 |
| --- | --- | --- |
| P0 | 状态轮询可能覆盖迟到的原生停牌。首次填入的缓存还可能让 ADL 复用收紧前的上限 | `61140acf` 分别跟踪 Gate 目录、风险档和原生规则，`01ed0513` 禁止撤销前已经发起的读取重新授权。复现同毫秒已有缓存与首次缓存、晚到的限额收紧、临发停牌和活单原号撤查 |
| P0 | Bybit 单腿 ADL 预先填入双腿目录，Aster 首次使用该缓存时可能将已收紧到 8 的限额恢复至 100 万 | `fa1834ef` 按原请求的发起和完成顺序区分旧缓存与迟到冲突，重复读取及派生数据沿用原请求序号。Aster 目录、风险档和 Hyperliquid 反向选腿三个用例修复前均失败，修复后通过 |
| P0 | 跨币等量平仓缺估值可能按平价挂单 | `61140acf` 同时约束任务准入和实际定价。Bybit USDC 与 Aster USDT 的两种挂单方向均验证缺价拒绝、恢复后按汇率报价。已成首腿按实成量独立对冲 |
| P1 | 规格冲突时旧确认仍可提交，直接请求可启用自动调仓 | `d4d992d8` 撤下委托、预览和确认，服务端重新核对组合、账户版本和规则。浏览器模拟推送身份冲突、恢复行情、重新预览及关闭已有调仓 |
| P1 | 账户读取期间规则可能被撤销，启动或继续任务仍可写入授权 | `01ed0513` 在最后一次异步读取后同步校验原始报价、最新规格和状态。已复现等待 ADL 快照时限额收紧后恢复，核对旧预览、暂停后继续均被拒绝，恢复后新授权及停用正常 |
| P1 | 带仓调杠杆缺价时可能展示首档并漏算保证金 | `d4d992d8` 阻断错合约、缺规格、标记价过期和无效汇率。替身持仓为 −100 MAGMA，标记价 1，5 倍降至 2 倍，显示预计新增 30 USD |
| P1 | 逐仓合约可启用 ADL，实际只减时无法按全仓执行 | `fa1834ef` 在页面和服务端核对含 Aster 组合的两腿全仓支持。浏览器验证逐仓拒绝启用且普通委托仍可见，恢复全仓支持后启用成功，规格缺失时可停用 |
| P1 | 单腿 ADL 查询收到对侧限额收紧但没有撤销旧报价，等待账户时也可能沿用对侧的旧全仓资格 | `dfbc19b8` 同时观察已收到的双腿目录和风险档，未额外请求对侧原生盘口。启用前复核另一腿的合约身份、有效期和交易资格。新增单腿读取及对侧撤权用例均先复现失败再通过 |
| P2 | 低价均价精度、调仓单位、旧只读说明、撤查夹具事件场所 | 使用高精度均价和标的单位，更新模块索引。发送真实组合的 B 腿事件并同步断言已检查撤销，无推送时也按原号撤单核对 |

增量复核确认上述问题已修复，未决 P0、P1、P2 均为零。对侧交易资格失效使用替身模拟。

## 检查证据

- Windows 原生 `pnpm check`、`node scripts/lint-ts.mjs`（零违规）和 `pnpm build:web` 通过。首轮 CrossEx 与回退扩展回归 1,846 项通过。合入主线变更后修正旧函数引用和前端拒绝消息映射，复跑检查通过。
- 最终功能提交的定向回归 357 项通过。命令为 `node --test --test-concurrency=2 test/crossex-aster.test.ts test/crossex-generic-recovery-speed.test.ts test/crossex-hyperliquid.test.ts test/crossex-lighter.test.ts test/crossex-client.test.ts test/crossex-portfolio-adl.test.ts test/crossex-books.test.ts test/crossex-multi-pair.test.ts test/crossex-refusal-contract.test.ts test/rollback-preview.test.ts "web/test/crossex*.test.mjs"`。涵盖双向 Maker 开平、实际数量 IOC、部分成交重启、回执丢失、只减回退、ADL、账户与原号、中文合约查询、换规、限额、风险档和回退提示。
- `node --test --test-concurrency=2 web/browser/crossex-venues.test.mjs web/browser/crossex-pairs.test.mjs web/browser/crossex-adl.test.mjs` 通过 19 项。最后一轮服务端改动后复跑 venues 和 ADL 11 项通过，页面与构建输入未变，复用构建和其余浏览器结果。使用本机构建、隔离服务和 Chrome，在 1280 与 390 宽度核对自定义、挂单腿切换、预览确认、冲突关闭、自动调仓停用及 ADL。MAGMA 示例仅生成两笔替身订单，Bybit 买入 POC、Aster 卖出 IOC。
- 仅用无凭据公开接口核对在售目录，551 个 Gate Aster 永续合约的身份及规格均能与 Aster 原生资料匹配。MAGMA 双腿的盘口、标记、交易规则及方向容量读取成功。此项不代表真实专户权限或成交能力。
- 未运行 WSL、真实专户、实盘委托、服务器部署。全量 Linux 验收和签名交付由正式发布提交的工作流把关。
