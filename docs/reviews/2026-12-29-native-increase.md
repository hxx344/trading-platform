# 原生跨所配对分时加仓与资金费率审查

2026-12-29，R3。[模块说明](../native-spread.md#配对分时加仓挂单首腿与已结算费率2026-12-29r3) · [执行器](../executor.md) · 回滚版本 [v0.403.1](https://github.com/hxx344/trading-platform/releases/tag/v0.403.1)

## 范围与证据

- 仓库 `hxx344/trading-platform`。功能基线 `b125cb39..3cf5808d`，修复增量 `3cf5808d..1b375891` 和 `1b375891..6a2a3fd2`。首审时原区间为 `747fb240..f2f3dbaf`。主线补入基本面替身兼容后，将独立分支变基到 v0.403.1，`git range-diff` 确认两笔改动内容一致，功能基线差异摘要不变。
- 交易涉及 `src/native-contracts.ts`、`src/native-spread/{adl-guard,execution-module,execution-price,executor-runtime,records,rules,timed}.ts` 及 `src/legs/{executor,pair-policy}.ts`。行情涉及 `src/live/hyperliquid-market.ts`、`src/native-spread/{details,funding}.ts`。页面涉及 `web/src/native-spread/` 下页面、表单、预览、费率组件和样式，另含模块与执行器文档、索引和对应测试。
- `git diff --binary --no-ext-diff` 原始字节的 SHA-256，功能基线为 `800530ad07b82fdd6b37825b56c73710d7378672613e5317b760477fd7b355c0`，修复增量为 `39b9f5538ff0bb0f7d8c9e3fcda0ff55c57498368591a3e702a38b46ea5c9c7d`，对冲增量为 `8c0a15d7b39ee2dc7de158e5ce4d0aa6d05af0ae83a0b98803443fcc8a92fa6b`，完整功能差异为 `b776a4db52f6626497d12994904cd74191edbaf311bd4ef465cdb0dc1ba69da6`。
- 两路隔离上下文只读首审，分别核对执行与资金边界、前端及费率。修复后换审查者仅复核增量、直接调用方和对应测试。交易增量包含新的停挂标记，按 R3 深审。安全复核用 Codex Security 对本地固定差异评估，未接入线上环境。

## 问题与处理

| 等级 | 触发与影响 | 处理和回归 |
| --- | --- | --- |
| P0 | 签名时两腿由 0.03 同时变成 0.04，仍是唯一配对，原检查可能继续发单 | 按同账户、合约单位、本批基线及已核实成交核对完整快照。冲突锁住新增首腿，既有成交仍按原流程收尾。模拟 IOC 与挂单均零发送，恢复原量也不重挂。另验部分成交追价、旧轮快照及外部减仓 |
| P1 | 签名时完整读仓仍在刷新，明确未发送却转人工 | 仅在分时加仓首腿确认未发送时保留瞬态原因。模拟挂起读仓，首批零进度，刷新后按原增量执行。未知回执仍走原号核对 |
| P1 | Hyperliquid 和 XYZ 的整点前缓存被算到下一期 | 用合约快照时间确定整点与有效期。两条替身测试先复现旧值，修复后跨期留空，新快照才能恢复 |
| P1 | 两组持仓共腿且合约排序不同，上市时间绑定错腿，重复拉取 | 订阅按合约键规范化并去重，读取还原真实多空方向。共腿测试一次读齐正负两组，浏览器验证请求顺序和反向符号 |
| P2 | 文档未限定整批深度适用范围 | 限定为有执行深度的 Binance 与 Bybit 组合，其余按原盘口或询价检查 |
| P0（增量） | 挂单部分成交的对冲保留量在追挂冲突后释放，首腿已外部减回底仓时仍可能单独开出对冲腿 | `guardHedge` 针对持仓冲突强制重读两腿。模拟 0.002 BTC 成交、150 USDT 对冲下限，两例原先均误发。修复后持续冲突等待人工且零发单，核清缺口时只补 0.002 BTC |

## 复审结论

首轮增量复审确认原 1 项 P0、3 项 P1、1 项 P2 已关闭，同时发现对冲保留量问题。第二次增量仅将已确认的加仓持仓冲突纳入双腿复核条件，独立复审确认该问题已关闭，新增 P0、P1、P2 均为零。合并范围不含服务器升级。发布提交的 Linux 检查与签名由主线 CI 和发布工作流执行。

## 验证和回滚

- Windows 原生 `pnpm check`、`pnpm build:web` 通过。使用本地标签归档提供历史快照，`node --test --test-concurrency=2 test/native-spread*.test.ts test/native-adl-recovery.test.ts test/hedge-chase.test.ts test/native-binance-leverage.test.ts test/native-execution-fast.test.ts web/test/native-pair-rates.test.mjs web/test/native-spread*.test.mjs` 通过 466 项。
- `node --test --test-concurrency=2 test/live-hyperliquid.test.ts test/chase.test.ts test/executor.test.ts test/executor-modules.test.ts` 通过 178 项。4 项 POSIX 文件权限用例在 Windows 跳过，由 Linux CI 覆盖。
- `node --test web/browser/native-spread-timed.test.mjs` 通过 8 项。替身 HTTP 和生产构建，1280 与 390 像素宽度验证配对带入、区间切换、空腿先挂、预览确认、成交对冲、进度与布局。未使用 WSL、真实账户、实盘委托或服务器部署。
- 对齐 v0.403.1 后复跑类型检查与模块集成、资金费率相关 38 项。第二次增量修复后再跑 `pnpm check`、`node --test --test-concurrency=2 test/native-spread-timed.test.ts test/native-execution-fast.test.ts test/hedge-chase.test.ts test/chase.test.ts test/executor.test.ts test/native-binance-leverage.test.ts` 266 项和分时加仓双视口用例，通过。复跑有重叠，未与前序结果累加。
- 交易回归的影响上限为错误新增敞口。复核会话隔离、同账户锁、绑定、临发数量与深度、先持久化再发送、未决不得重发、按净成交对冲和人工交接。费率读取只提交公开合约标识，独立于交易条件。无数据库迁移或凭据变更。
- 回滚前停止相关计划并核清原单、对冲和实仓，保留账本。已核实正式版附件，并以 `v0.403.1` 实际解码器读取新版本模拟账本。普通及只挂单的分时加仓等待态均转人工复核，执行态进入停止且保留原任务编号。
