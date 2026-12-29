# 2026-12-30 · CrossEx 路由拒单补差与对冲参考价

## 范围与结论

R3。基线 `0667deaa`（`v0.422.0`）。[模块约定和回退](../crossex-repair.md)。仅审查 `src/crossex/{client,evidence,ledger,types,service,generic-exec,auto-resume}.ts`、`test/crossex-portfolio-adl.test.ts` 和模块说明，沿调用关系核对直接相关的任务授权、UID 写锁和分仓归属。审查者均以隔离上下文只读方式运行。每轮固定提交，复审仅看对应增量。

第二轮独立复审通过，P0、P1 全部闭环，未发现待登记的 P2。代码截止 `c3f7879c`。以下均为 Windows 本地验证结果。

## 问题与复核

首审两路分别核对资金执行与回执证据。合并同源问题后，`0667deaa..e4d71342` 有 3 个 P0 和 1 个 P1。第一轮修复为 `e4d71342..0a437d6f`。

| 编号 | 触发与影响 | 修复和失败回放 |
| --- | --- | --- |
| P0-1 | 双 FOK 第二腿的同号错向回报可丢失，后到路由核零仍可缩量 | `client.ts` 的 `classify`、`candidateAliases` 与 `evidence.ts` 持久化冲突。回放错向、ADL、双向持仓、错误数量和回号前无客户号的同号成交 |
| P0-2 | 已核零后，历史返回的成交在无在途或另一单在途时可能被忽略 | `privateReads` 和服务推送共用 `checkLateRouterEvidence`，在按当前原号过滤前核查本批历史拒单。回放迟到订单、逐笔、重启、别的合约同号和新在途 |
| P0-3 | 不同客户号复用同批已成受理号，可能重复记账或继续缩量 | `ledger.ts` 的 `hasBatchHedgeId` 在入账前按绑定、任务、组合、批次和合约查执行记录。回放部分成后同号拒单、缩量满成后同号拒单和重复满成 |
| P1-1 | 缩量委托发前明确被否决，下一次可能恢复原量 | `submitAndWait` 仅在确定拒绝且无反证时清在途并撤权交接。验证重启不续发，未知回执继续按原号核对 |

第一轮独立复审确认 P0-3、P1-1 闭环。P0-1 和 P0-2 各剩一个边界，第二轮修复为 `0a437d6f..c3f7879c`。

- P0-1。原来只在拒单终态拦截不可读成交字段。现对通用对冲的 `OPEN`、不带状态等回报也核查明确给出的数量、均价、成交额和费用。核零前保留未决，核零后撤权。用同时间戳、非字符串数量和费用验证两条路径。
- P0-2。最后一片已配平时，关账前尚未结束的历史读取可能失去原号索引。`reconcileGenericAccount` 在有无在途两条路径均等待已开始的读取，再核实账户并检查账本版本、授权及新读取。测试同时覆盖已有并行读取、核仓中开始读取、最后一笔失联后按原号结清和无冲突正常续跑。
- 自审追加。连续快速拒单达上限时不再发补差，沿用 `HEDGE_MIN_MS`。跨重启验证第 2999 毫秒不减仓，第 3000 毫秒重新核实后仅发一张只减单。

第二轮由新的审查者只读核对 `0a437d6f..c3f7879c`。确认 `client.ts:1553–1567`、`generic-exec.ts:2327–2341、2390–2394、2422–2426`、`auto-resume.ts:696–716` 的上述保护生效，核验 `test/crossex-portfolio-adl.test.ts:802、937、970、1014` 的实际断言并复用本轮检查结果。前一轮已关闭的 P0-3 和 P1-1 未改动。

## 本地安全审查

Codex Security 的差异扫描入口返回 `Review changes requires a non-bare Git worktree with a resolvable HEAD.`。原生 Git 核实该独立工作树非裸、HEAD 可解析。改用同插件的 `assess-patch-risk` 对各固定提交区间做只读审查，按原始补丁字节计算 SHA-256，并通过本地 `validate-patch-risk-assessment` 校验。未创建远程扫描，未使用 Daybreak。资金执行与持久化状态均影响正式交易。前两轮存在阻断项，最终增量已消除这些问题。实盘环境仍未验证，回退需先核实在途和持仓。

| 区间 | `git diff --binary --full-index --no-ext-diff --no-textconv` 的 SHA-256 |
| --- | --- |
| `0667deaa..e4d71342` | `daeac1a02d621f9b8900d923ac1d670d8484fcef374c1be8852f76de3eeab640` |
| `e4d71342..0a437d6f` | `95be821526306800ae762c5d8fa371a2c26cd2af81d01db507c64cbf52de96bb` |
| `0a437d6f..c3f7879c` | `e8d217e3e61a3ce82eeb4c1fc0ccf61cf8e31c126f9a63f1d5726a2e6b02a768` |

风险集中在拒单后重复对冲、跨合约认领和过早回退。原号、账实和授权相互独立。只有精确查单可给出结构化拒单证据，私有历史与推送只能否决。新参考价仅写本地执行记录，不参与交易请求及授权判断。未改变凭据、命令接口、数据库表、共享额度和首腿开仓条件。

## 实际验证

Windows 原生 Node.js 24.22.1、pnpm 11.25.0。隔离临时账本、内存盘口、HTTP 及私有流替身。

- `pnpm install --frozen-lockfile` 通过，无锁文件改动。三次代码提交均通过 `pnpm check` 和 `git diff --check`。
- 同一组定向测试，功能基线 225 项、第一轮修复 229 项、第二轮修复 231 项通过。重点断言覆盖 `0.1 → 0.05 → 0.05`、奇数步长、已成量、只减回退、撤权、过期、预算、保证金、深度、分仓、临发、重启以及买卖方向参考价。

```powershell
node --test --test-concurrency=2 --test-reporter=spec test/crossex-portfolio-adl.test.ts test/crossex-auto-resume.test.ts test/crossex-client.test.ts test/crossex-generic-recovery-speed.test.ts test/crossex-multi-pair.test.ts test/crossex-exec-r3-audit.test.ts
```

没有页面改动，未做网页构建或浏览器验收。按分工不运行 Linux 全量、真实账户、服务入口或服务器操作。本地分支留待统一集成、CI 和发布。回滚前撤销自动授权、核清全部在途和两腿归属、保留账本，再退至 `v0.422.0`。
