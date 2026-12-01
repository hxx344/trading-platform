# DEX 价差实盘准备与自适应套利去冗余收口审查

2026-12-01，R3（收口「实盘准备」与「自适应套利」之间重叠与互相拦截的风险限额及界面复杂度：单一实盘风控基准 `liveRiskGlobal()`、新增 `POST /api/varlighter/arb/config` `syncLivePairs` 一键联动实盘白名单并接入 HL 代理核验与并发原子锁、`ArbView`/`StateRow`/`LiveCandidate` 状态与限额冲突透出、`arbSnapshotFor` 与 `arbView` 纯化自适应口径统计、`sequential` 模式收敛、全局旧风控与高级执行参数折叠，以及 `readiness()` 计入纯 `arbConfig` 配对与实盘限额）。基线 `87186c8`（`v0.141.0`），目标发布 `v0.142.0`，回滚版本 `v0.141.0`（未改 SQLite 表结构且保留隐藏旧全局字段透传、`syncLivePairs` 不落盘，可直接降级至 `v0.141.0`）。

范围（相对 `87186c8` / `origin/main`）：

- 后端与视图：`src/varlighter/{arb-adaptive,engine,views}.ts`、`src/dex/host.ts`
- 前端与样式：`web/src/varlighter/{VarLighterArb,VarLighterDetail,VarLighterLive,VarLighterPage,VarLighterReady}.tsx`、`web/src/varlighter/{varlighter-arb-form,varlighter-form}.ts`、`web/src/varlighter/varlighter.css`
- 单测与文档：`test/{dex-arb-adaptive,dex-spread-hotpath}.test.ts`、`web/test/{varlighter-arb-form,varlighter-form}.test.mjs`、[dexspread.md](../dexspread.md) 第 38 节、[frontend.md](../frontend.md)、本审查记录

两轮独立只读审查（每轮新开 `research` 子代理，上下文隔离；第 2 轮已达 `0 P0 / 0 P1`，其提出的最后 1 项 P2 残留及 P3 简写均已在收口前修复并通过完整构建与单测）：

1. **第 1 轮（全量 `git diff origin/main`）**：结论为 **`0 P0 / 1 P1 / 3 P2 / 3 P3`**（1 项 P1 阻断、未过 R3 门槛）。
2. **第 2 轮（增量复审）**：确认第 1 轮 **P1 与 P2-1 均已彻底关闭，达到 `0 P0 / 0 P1`**（同时发现 P2-2 在跨字段倒挂校验上仍有 1 处残留及 2 项 P3 保留）。随后已即时补齐 `ARB_RANGE_PAIRS` 跨字段联合报错与 `VarLighterPage.tsx:230` 冗余条件简化并补单测验证，同时写入本审查记录关闭 P2-3。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P1 | `arbView()` 仅过滤顶部 `summary`，`arbSnapshotFor()`（`engine.ts:1037`）与候选行遥测（`engine.ts:2889-2891`）仍把非自适应已平仓单传入 `summarizeArbTelemetry()`，混染同配对 24h 指标及自适应入场/滑点/缩量阈值 | **已修**：`arbSnapshotFor()` 入口统一按 `item.strategy?.arb === true` 过滤；`arbView()` 对 `arbSnapshotFor`、候选行 `telemetry` 及 `gateOf` 统一传 `arbClosed`；`dex-arb-adaptive.test.ts` 同配对补充带 `orders` + `singleLeg: true` 的非自适应单回归校验（`sentCount === 0`、`singleLegCount === 0`、`trades === 1`） |
| R1 P2-1 | `VarLighterArb.tsx:319` 与 `VarLighterLive.tsx:195` `<details open={advOpen \|\| hasAdvErrors}>` 在报错时抑制 `onToggle`，导致原生 DOM `open` 与 React 状态失步或改对末位字符瞬间误折叠 | **已修**：改为 `useEffect(() => { if (hasAdvErrors) setAdvOpen(true); }, [hasAdvErrors])` + 单一受控 `open={advOpen}` 与正常 `onToggle`（Hooks 均置于提前返回前） |
| R1 P2-2 & R2 残留 P2 | `sequential` 下隐藏 IOC 滑点字段但表单仍校验证明错误（含 `minIocSlippageBps > maxIocSlippageBps` 等跨字段关系），造成错误隐藏且保存/回测按钮禁用 | **已修**：`varlighter-arb-form.ts` 抽出共享表 `ARB_RANGE_PAIRS`，让 `arbFieldErrors` 与 `parseArbConfigForm` 共用跨字段校验，并让 `arbVisibleFields(openMode, errors)` 在任一 IOC 滑点字段存在单字段或跨字段报错时保留展示；`varlighter-arb-form.test.mjs` 补齐单字段与跨字段测试用例 |
| R1 P2-3 | `docs/dexspread.md` 引用的审查记录尚未落盘 | **已修**：即本文件 |
| R1 P3 (3 项) | (1) 关闭自适应时 `syncLivePairs` 提示固定拼接「已同步实盘白名单」；(2) `VarLighterPage.tsx:230` 接管提示仅在 `!row.enabled` 展示；(3) `VarLighterArb.tsx:131` `!row?.liveSelected` 与 `!row.liveSelected` 写法 | **已闭环**：(1) 改为根据 `savedCfg.enabled` 区分文案；(2) 简化为 `row.arb`；(3) `newLivePairs` 保留基于已加载 `data.candidates` + `!row?.liveSelected` 兼容未在列表内条目 |

独立审查确认无误的核心维度：

- **单一风控基准（`liveRiskGlobal()`）**：有 `liveTrader` 时仅放宽 `maxOpenPositions`/`maxTotalNotionalUsd`/`dailyLossLimitUsd`，保留 `global.paused` 最高优先级拦截与页面解除入口、保留滑点/净利/报价新鲜度/手动费率及无实盘时的原始全局限制；前端保存基线参数时通过 `globalRequest(..., current)` 回传隐藏旧值确保 `v0.141.0` 回滚不丢配置。
- **`syncLivePairs` 联动与并发原子性**：非布尔 `syncLivePairs` 返回 `400` 且不持久化进 `arbConfig`；关闭自适应时不提前追加新配对，保留普通策略已启用配对与手动白名单；开启联动时经 `applyLiveSettings`（HL 代理核验、`EntropyAgentDenied` 联动关停、`liveSettingsRevision`）+ `arbConfigSaveSeq` + `beforeCommit: () => assertArbDepthLimit(next)` 原子提交，拒绝、超 10 腿上限或被并发保存取代（`409`）时绝不污染 `liveSettings.pairs` 与 `arbConfig`。
- **只读权限与前端安全**：`read-token.ts` 与 `host.ts` 只读接口/CSRF 边界完整，无私钥或凭据回显，无内联 `style` 属性，符合严格 CSP。

已运行：

- 最后一次源码/测试改动后通过：
  - `pnpm check`：通过（`30.8s`，`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）。
  - `pnpm build:web`：通过（`2.3s`，Vite `656ms`）。
  - DEX/前端与服务端 9 组回归测试：
    - `node --test --test-reporter=dot test/dex-arb-adaptive.test.ts test/dex-live.test.ts test/dex-spread-hotpath.test.ts test/varlighter.test.ts web/test/varlighter-arb-form.test.mjs web/test/varlighter-form.test.mjs`：全部通过（`32.4s`）。
    - `node --test --test-reporter=dot test/dex-service.test.ts test/dex-keys.test.ts test/http.test.ts`：全部通过（`7.5s`）。
- 审查前（R1/R2 微调前）已通过本地替身服务 `127.0.0.1:4735`（`node scripts/dev-varlighter.ts --port 4735`）在 `1280×800` 与 `390×844` 双视口浏览器全页与交互验收（0 console error / pageerror / CSP、0 整页横向溢出，含 `sequential` 保存切换与 `parallel_ioc` 还原实测，详情见 [frontend.md](../frontend.md)）；后续仅调整了 `arbSnapshotFor` 过滤、`<details>` `useEffect` 与跨字段错误提示并通过上述 `pnpm check`、`pnpm build:web` 及 9 组单测。

未运行：

- 本机全仓测试、Linux `install.sh` / `systemd` 与 POSIX 文件权限检查（本机为 Windows；随分支触发与主线 `ci.yml` 在 Ubuntu runner 上完整运行核验）。
- 真实账户环境下的实盘开启状态下自适应同步弹窗、`parallel_ioc` / `sequential` 实盘下单与单笔/持仓上限截断表现。
