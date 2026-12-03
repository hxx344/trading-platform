# 架构 D2 的 DEX 回归平仓门槛审查

2026-12-03，R3。范围为 `v0.159.2`（`2b22c14`）到候选树 `f8c34f70bf9a` 的 DEX 持仓策略、固定样本回放和模块说明。回滚版本为 `v0.159.2`，沿用配置、最新账本和逐笔录制数据。[生产策略](../../src/varlighter/strategy.ts) · [回放](../../test/varlighter.test.ts) · [DEX 文档第 47.3 节](../dexspread.md#473-架构-d2-的回归平仓门槛与离线回放)

## 独立代码审查

- 首轮只读审查基于候选树 `50df9a368209`。确认定时采样和盘口推送共用 `decide`，按当前加权基线与实际剩余数量对应的报价计算，持有时间取 `sample.t`。缺可成交价时等待，有价时先判止损和超时，再判回归。原有的单腿保利豁免、D1 录制、样本落库后交接平仓信号均沿用。审查者在 Windows Node 加载两个固定 Git 树，逐项对比 `decide` 的 65,448 组完整输出，结果一致。[生产接线](../../src/varlighter/engine.ts)
- 首轮发现一项 P2。回放把持仓入场基线和当前中位数设成同一个值，错用入场基线时测试仍会通过。已将入场基线固定为 0 基点、当前中位数固定为 4 基点，保留原报价帧和期望。
- 第二位只读审查者复核 `50df9a368209` 到 `f8c34f70bf9a`。正确版本的两组样本全部通过。分别在内存将回归偏离与持有衰减错接入场基线时，新样本会报错。两个方向首次回归仍发生在持有 90 分钟的样本上。P2 已关闭，最终 P0、P1、P2、P3 均为 0。

## 本地资金边界核查

沿固定差异核对行情、实盘持仓和策略输入直到执行器受理。新增函数同步比较数值，只返回回归放行或拦截原因。`decide` 沿用持仓判断的原有返回格式，引擎仍按原持仓编号交接，执行器重新检查回归净利和报价，并沿用既有的只减仓、签名、发送、核单和恢复路径。固定差异中未发现新增资金或权限问题。D3 继续处理签名、订单交接与恢复。[信号交接](../../src/varlighter/engine.ts) · [执行复核](../../src/varlighter/live.ts)

Codex Security 的本地 `security-diff-scan` 在绑定工作树及复核过树哈希的普通 Git 副本上均返回 `Review changes requires a non-bare Git worktree with a resolvable HEAD.`。本节记录的是本地静态核查，插件未生成扫描结果。

## Windows 验证

- 提取前在 `v0.159.2` 生产源码上运行初版 D2 固定回放，两项通过。提取后运行 `node --test --test-concurrency=2`，覆盖 `varlighter`、`dex-spread-hotpath`、`dex-arb-adaptive`、`dex-live`、`dex-ticks`、`dex-binance-ticks`、`architecture` 七个测试文件，261 项全部通过。涵盖实盘替身回归、止损升级、时间衰减、指数加权基线及 D1 录制。
- 修正回放基线夹具后，`node --test --test-name-pattern '^D2 回归平仓回放' test/varlighter.test.ts` 两项通过，`pnpm check` 与 `git diff --check` 通过。固定样本比较有效出场线、偏离、可成交浮盈、拦截原因及首个回归样本时刻，覆盖净利等号、旧仓缺成本、宽点差和紧急出场优先级。
- 从 Git 归档基线和定稿生产源码，用 `node deploy/component-digests.mjs` 比较四组件。仅 DEX 指纹变化（`a95059d3cbe12a` → `3980612b079d41`）。复核修正只改测试夹具，复用该结果。

## 未运行

全仓 `pnpm test`、前端构建及浏览器、Linux 安装与 systemd 验收、GitHub CI、真实账户及真实交易所。前端对策略模块只有类型引用；Linux 和 CI 随主线合入处理。回放止于策略信号，替身引擎覆盖信号交接与执行回归。
