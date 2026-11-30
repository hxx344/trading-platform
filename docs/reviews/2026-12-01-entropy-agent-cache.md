# Entropy 授权核对改为缓存 R3 审查记录

2026-12-01，R3（凭据与下单前授权核对）。基于主线 `38e53fa`（`v0.136.0`），目标版本 `v0.136.1`，回滚版本 `v0.136.0`（`sudo bash install.sh --version v0.136.0`；不改库结构、`config.json`、`secrets.json` 与设置项，可直接回退，回到每笔下单前核对）。设计与影响面见 [dexspread.md](../dexspread.md) 第 34 节。

范围：

- 缓存状态机：`src/varlighter/agent-proof.ts`（新增）
- 引擎接线：`src/varlighter/engine.ts`（`startAgentCheck` 写入与作废缓存、`checkEntropy`、后台补核 `agentRefreshTick`、测试入口 `entropyAgentGuard` 与 `entropyAgentTick`）
- 测试：`test/agent-proof.test.ts`（新增）、`test/dex-livekeys.test.ts`（两条引擎用例）
- 文档：`docs/dexspread.md` 第 32、34 节

提交：`82dedf7`、`4d91b3d`、`3230d5e` 与第 3 轮的修复提交。

审查共四轮，每轮新开一个只读 `r3-reviewer` 子代理，只交给它差异范围与待核查重点，不附作者的结论。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P2 | 后台定时器间隔（30 秒）等于补核阈值（龄满 30 秒）。受定时器相位影响，结果可能在补核返回之前就满 60 秒过期，又退回当场核对 | 已修（`4d91b3d`）：改为每 5 秒检查一次（`AGENT_TICK_MS`），龄满 30 秒才补核 |
| 第 1 轮 P2 | 只要实盘开着就补核，没有看配对里有没有 Entropy 腿。只开 Lighter 配对时，留着的旧凭据会无限期引来查询 | 已修（`4d91b3d`）：只在以下任一情况补核：实盘开着且配对含 Entropy 腿、Entropy 腿有持仓、Entropy 正在测速。判断与 `liveSettings` 共用 `pairUsesEntropy` |
| 第 1 轮 P2 | 只测了缓存状态机，没有测引擎接线；有一条用例的标题与它的断言不符；审查记录尚未写 | 已修（`4d91b3d`）：补引擎用例，覆盖缓存命中不查询、核对在途照常发出、较新的拒绝与被取代的较早成功、满 60 秒、移除凭据五种情况；改正用例标题；补写本记录 |
| 第 1 轮 P3 | 文档写的"实盘未停止"，实际含义是服务未停止 | 已修 |
| 第 2 轮 P2 | 一次被取代的核对如果拿到明确拒绝，即使它比缓存里的成功更晚发出，也会被整个丢掉；在取代它的那次核对返回之前（最长 20 秒），更早的成功仍然放行 | 已修（`3230d5e`）：被取代且是现用凭据、代次没变、拿到 `EntropyAgentDenied` 时，作废记住的成功，不设失败状态，并补引擎用例 |
| 第 2 轮 P2 | 后台补核没有测试 | 已修（`3230d5e`）：补核抽成 `agentRefreshTick`，补引擎用例覆盖未满 30 秒、满 30 秒、刚补过、实盘关闭、失败待重试、停服六种情况；有 Entropy 持仓这一条件改为复用 `venueInUse`，文档写明它没有单独用例 |
| 第 3 轮 P1 | `3230d5e` 新增的 `clearOlder` 单测把记录时刻设在当前时刻之后，第一个断言就失败；提交却写了"已运行"。原因是作者把本机输出里的 "pass 7 / fail 1" 看错了，CI 的 Test (1) 也因此失败（[46510544025](https://github.com/hxx344/trading-platform/actions/runs/46510544025)） | 已修：`clearOlder` 连同这条单测一起删掉（见下一行）。本轮修复后实际运行并核对了通过数 |
| 第 3 轮 P2 | 是否作废成功比的是两次核对的发出时刻，不是拒绝被观测到的时刻。较早发出的核对晚到并拿到拒绝时，较新的成功仍会再放行最多 60 秒 | 已修：现用凭据、代次没变的核对即使被取代，只要拿到明确拒绝就无条件清掉缓存，代价只是多一次核对 |
| 第 3 轮 P2 | 引擎用例在断言抛错之前，没有先确认 `prepared` 仍然可用；"失败待重试"一段没有区分是失败状态还是核对仍在途 | 已修：先断言 `prepared()` 能通过，再断言拒绝之后抛错；补断言测速视图里的 Entropy 失败原因 |
| 第 3 轮 P2 | 文档措辞写"龄超过 30 秒""更晚发出"，与代码不一致；审查记录尚未提交 | 已修：改为"满 30 秒"和"不论两者谁先发出"；本记录随修复一起提交 |
| 第 4 轮 | 见文末 | 见文末 |

已运行：

- `pnpm check`、`pnpm build:web`；
- 本机 `node --test test/agent-proof.test.ts`（7/7 通过），以及 `test/dex-livekeys.test.ts` 中的 Entropy 授权用例（4/4 通过）；
- 分支 CI：`82dedf7` 通过（[46507806566](https://github.com/hxx344/trading-platform/actions/runs/46507806566)）；`4d91b3d` 通过（[46509366454](https://github.com/hxx344/trading-platform/actions/runs/46509366454)，systemd 拓扑组首次偶发失败，curl 返回 618，重跑后通过）；`3230d5e` 见文末。

未运行与限制：

- 下单准备时间回到个位数毫秒，要在服务器升级后用只读 MCP（`varlighter view=live`）查看新订单的 `prepMs` 实测。
- 被撤销的 agent 签的单是否一定被交易所拒绝（第 34.3 节的前提），没有用真实账户实测。
- 后台补核在真实 Hyperliquid 上的耗时与限额占用，没有实测。
