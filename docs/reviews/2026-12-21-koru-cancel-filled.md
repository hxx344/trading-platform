# KORU 分批开仓撤单查无与满成并发

2026-12-21，R3。首审 `425b4095..9495b51e`，两轮增量修复 `9495b51e..25663c94`、`25663c94..246086a2`。涉及 `src/crossex/{client,maker-state,rpi}.ts`、`test/crossex-{client,ws}.test.ts`、[模块文档](../crossex.md)和索引。回滚前停止新增、按原号核清在途挂单和已对冲数量，核实两腿实仓及归属。保留账本和配置，回退至已确认八项附件的正式版 `v0.351.7`，无迁移。

## 隔离回放

使用实际执行服务、签名客户端、私有推送解析和隔离 SQLite，行情与交易所请求均进入替身。起仓 1,000 股，计划 9,000 股，每批 200 股，间隔 1 秒，最低价差 1 bp，滑点 10 bp。配对 1,600 股后，第九批在逆价撤单时全部成交，撤单回执为 `100001` 和 `TRADE_ORDER_NOT_FOUND_ERROR`。旧版已配对 1,800 股，两腿实仓各 2,800 股，仍提示「撤单回执异常，余单已核实，计划暂停」。旧提示未保存具体回执，不能认定真实任务的错误码。

修复后核实撤单返回后的原号终态、足额对冲、空挂单、双腿实仓及剩余保证金。到 999 毫秒只发过本批的两笔委托，到 1 秒后才新开一批，配对量变为 2,000 股。拆分成交 4 股及 6 股时只按增量对冲。撤单查无没有重挂权限，已暂停任务不自动恢复。

## 独立审查与修复

先做隔离只读规划和作者自审，固定功能提交后做独立只读首审。以下反例均在首审基线上实测触发。

| 级别 | 触发与后果 | 修复和验证 |
| --- | --- | --- |
| P0-1 | Binance 推送撤单后原号查到满成，清理对冲回报时丢失反证，允许续批 | `maker-state.ts` 的 `checkTerminal` 逐张保留冲突，`hedge-contrary` 与 `early-hedge-contrary` 均只核清已成交量，后续暂停 |
| P0-2 | Gate 撤单前后查单的终态或均价不同，首个终态暂留后被覆盖 | 同一检查保留两次终态，`cancelled`、`average` 暂停，`consistent` 仅对冲一次并续批 |
| P0-3 | 对冲后资产推送收紧余额，REST 仍报充足，批末未按实际余额核算余量 | `rpi.ts` 在最终核仓后按受限余额和剩余计划重算，`zero-budget`、`low-budget` 均暂停 |
| P0-4 | 两次对冲共用交易所编号，汇总覆写后配对量看似足额 | `recordSettled` 记录重号，`handleInterruption` 复核明细合计与成交量，`reuse-id` 禁续 |
| P2 | 其他合约挂单被过滤，可能误判专户空挂单 | `client.ts` 记录未经过滤的完整列表，在本次续批核仓时检查，`foreign-symbol`、`mixed-list` 均转待核 |

首轮增量复审确认以上问题均已闭环，并指出跨重挂路径。P0-5 在 `25663c94` 上复现，首张成交 4 股后成功撤余，对冲单却为 `CANCELLED` 且报告成交 4 股。随后重挂 6 股遇撤单查无并全成，仅检查末张明细会放行。现核实本批每笔对冲终态、整批合计和末张合计。两次重挂回放分别验证首笔对冲为 `FILLED` 时按间隔续批、为 `CANCELLED` 时暂停。另核对薄深度叠加余额 15 USDT 的 `thin-low-budget`，保证金不足仍暂停。

第二轮增量独立复审确认 P0-5 已闭环，未发现新增问题。P0、P1、P2 均无未决项。

Codex Security 工作台未能识别 Windows Git 工作树，未生成工作台报告。改用其本地固定差异工具提取首轮七个文件及增量五个、两个文件，核对私有请求绑定与错误分类、原号与回执时序、双腿数量归属、成交反证、余额与停止门禁。只有本地固定分类进入提示，交易所错误正文不回显。

## 验证

- Windows 原生 Node 24.22.1。首轮 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。网页输入未变，复用构建结果。
- `node --test --test-concurrency=2 test/crossex-ws.test.ts test/crossex-rpi.test.ts test/crossex-execution.test.ts test/crossex-r3-hardening.test.ts test/crossex-client.test.ts test/crossex-refusal-contract.test.ts` 在首审基线 514 项通过，在首轮修复后 524 项通过。
- 两轮修复后分别运行 `pnpm check` 和 `node --test --test-name-pattern="KORU 分批撤单查无|REST 撤单须绑定|WS command 将空字符串" test/crossex-ws.test.ts test/crossex-client.test.ts`，分别通过 33 项、36 项。末次只改变查无续批的明细核验，复用其余回归结果。`pnpm lint:ts` 通过。
- 未修改网页交互，未做浏览器验收。未连接真实交易所、账户或服务器。全量测试和 Linux 验收由主线 CI 执行。
