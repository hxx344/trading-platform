# DEX 价差自适应套利每配对参数演化可视化审查

2026-12-01，R3（为 DEX 价差 `#/varlighter/arb` 自适应套利模块新增每个配对的自适应参数演化因果回放与量化示波器可视化：新增纯因果重放核心 `arb-history.ts` 与只读工作线程 `arb-history-worker.ts`，扩展 `GET /api/varlighter/arb/history` 并对称纳入 `read-token.ts` `portfolio` 白名单，为 `runBacktest` 自适应模式附带 `adaptiveTrace`；前端扩展 `SvgPlot` 图层发光 `filter` 与裁剪区 `underlay`，构建 4 联 220° 弧形 HUD 仪表、公式能量拆解条、3 轨 4 图共享十字准星示波器、`ArbMiniSpark` 行内火花线与 `ArbBacktestTraceChart`）。基线 `fddacdb`（`v0.142.0`），目标发布 `v0.143.0`，回滚版本 `v0.142.0`（未修改实盘下单状态机、`live.ts` 边界、`arbConfig` 存储结构或 SQLite 表结构，可直接无损降级至 `v0.142.0`）。

范围（相对 `fddacdb` / `origin/main`）：

- 后端与接口：`src/varlighter/{arb-history,arb-history-worker,backtest,engine,views}.ts`、`src/dex/host.ts`、`src/read-token.ts`
- 前端与预览：`web/src/svg-plot.tsx`、`web/src/varlighter/{ArbAdaptivePanel.tsx,VarLighterArb.tsx,varlighter-arb-viz.ts,varlighter.css}`、`scripts/dev-varlighter.ts`
- 单测与文档：`test/dex-arb-adaptive.test.ts`、`web/test/varlighter-arb-viz.test.mjs`、[dexspread.md](../dexspread.md) 第 39 节、[frontend.md](../frontend.md)、本审查记录

两轮独立只读审查（每轮新开 `research` 子代理，上下文隔离；第 2 轮已达 **`0 P0 / 0 P1`**，提出的最后 1 项 P2 与 2 项 P3 建议及文档落盘均已在最终收口前修复并重新通过检查与构建）：

1. **第 1 轮（全量差异审查）**：结论为 **`0 P0 / 3 P1 / 3 P2 / 2 P3`**（存在并发缓存写回、HUD 更新与 SVG 裁剪 3 项阻断）。
2. **第 2 轮（增量复审）**：确认第 1 轮全部 3 项 P1 与 3 项 P2 均已闭环，达到 **`0 P0 / 0 P1`**，补充发现 `ArbGaugeCard` 同源 `filterUnits` 遗漏（P2）及 `bounds` 实时推导、`hydratedSparks` 目录清理签名（P3），现已全部修复并写入本审查记录。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P1-1 | `engine.ts` `arbHistoryViewAsync` 在 `await arbHistoryAsync(...)` 返回后才调用 `arbSnapshotFor(pair, time, false, arbClosed)`，若异步期间 `refreshCatalog` 切换 `growthMode: 'disabled'` 或 `onFinished` 平仓，会把过期快照写入实盘共用的 `arbSnapshots`（最长 `300s` 内绕过 `growthMode` 拦截） | **已修**：将 `arbSnapshotFor(pair, time, false, arbClosed)`、`configBounds`、`refreshSec`、`openMode` 与 `windowHours` 提前至 `await` 之前同步固定；`test/dex-arb-adaptive.test.ts` 新增 `await` 期间并发切换 `growthMode=disabled` 回归用例，验证 `arbSnapshots` 保持最新拦截态不被回写污染 |
| R1 P1-2 | `ArbAdaptivePanel.tsx` `activeCurrent` 无条件优先 `history.current`，且 `latestRevKey` 漏掉 `maxClipsPerPair` / `clipStepBps` / `clipCooldownSec` / `growthMode` / `feeRoundTripBps` / `adaptive.at` | **已修**：`activeCurrent` 改为按 `.at` 时间戳选最新完整 `AdaptiveSnapshot`（`liveAdaptive.at >= histAdaptive.at` 优先实时快照），绝不跨点拼字段；`latestRevKey` 补齐上述全部字段 |
| R1 P1-3 & R2 P2 | `ArbMiniSpark`、`ArbOscilloscopeCharts` 与 `ArbGaugeCard` 的 SVG `<filter>` 未设置 `filterUnits="userSpaceOnUse"`，曲线为水平直线（`getBBox().height === 0`）或微幅圆弧时会被默认 `objectBoundingBox` 裁剪消失 | **已修**：上述全部发光 `<filter>` 均显式设置 `filterUnits="userSpaceOnUse"` 与覆盖坐标系的 `x/y/width/height`，避免任何恒定阈值或微幅圆弧消隐 |
| R1 P2-1 & R2 P3-2 | `VarLighterArb.tsx` `hydratedSparks` 在配置、限额或目录 `growthMode`/费率变更时未清理 | **已修**：引入涵盖 `data.config`、`livePerTradeUsd`、`liveSlippageBps` 及各候选 `growthMode`/`feeRoundTripBps` 的 `arbTuningSig` 监听与保存成功回调，变更即清空旧火花线缓存 |
| R1 P2-2 | `ArbOscilloscopeCharts` 仅轨 1 挂载 `defs`，轨 2/3A/3B 跨 `<svg>` DOM 引用图案/滤镜 ID | **已修**：轨 1 / 2 / 3A / 3B 各自挂载独立 `useId()` 前缀 `<defs>`，零跨 `<svg>` ID 依赖 |
| R1 P2-3 | `test/dex-arb-adaptive.test.ts` 已知 Var 腿拒绝用例未命中 `invalid_params`、`capArbHistory` `gapBefore` 未真实触发丢弃传播及边界覆盖不足 | **已修**：补齐 `pollVar + rh` 生成真实 `var:NVDA|rh:NVDA` 配对验证 `invalid_params`、多时段翻转下迫使 `gapBefore` 中间点被丢弃并向后传播、样本不足/`fees=null`/`clipUsd < minFloorUsd`、`hours`/`points` 非法边界，以及前端 `arbRegimeBands`/`arbMiniSparkGeometry`/`arbGaugeArc`/`buildArbPlotSeries` 边界单测 |
| R1 P3-1/2/3 & R2 P3-1 | 悬停受阻点三处重复输出 `blockedReason`；轨 3B 两条参考线同值时报重复 React `key`；`bounds` 滞后于当前 props；文档写 `LRU 16` | **已闭环**：`resolveArbHudState` 悬停受阻点置 `reasons: []`；轨 3B `references` 在差值 `< 1e-6` 时去重；`bounds` 优先按当前 props 实时推导；`docs/dexspread.md` 改为 `FIFO 16` |

独立审查确认无误的核心维度：

- **严格因果与无未来泄漏**：`replayArbHistory` 严格在评估完成后才将样本推进 `BaselineTracker` 与 `historyWindow`，因果遥测按 `(closedAt ?? updatedAt) <= sample.t` 过滤；当 `snap.breakdown === null` 时全部阈值与切片字段置 `null`，绝不使用 `failSnapshot` 默认占位值；`capArbHistory` 显式保护 `limit=0`/`1` 并传递 `gapBefore`。
- **只读与鉴权边界**：`GET /api/varlighter/arb/history` 仅限双实时流配对、拒绝未知查询键与越界窗口，`read-token.ts` 收紧为 `portfolio` 作用域、`['symbol', 'hours', 'points']` 与 512 KiB 限额；`arb-history-worker.ts` 以只读事务（`PRAGMA query_only=ON`）隔离计算并纳管进 `historyWorkers` 生命周期。
- **CSP 与设计系统**：改动范围内零内联 `style=`（`.svg-plot-tooltip` 既有定位除外）、零 `<style>`/`<script>`、零硬编码 `#hex` / `rgba(...)` 颜色，全量使用 `web/src/tokens.css` 变量。

已运行：

- 最终代码与文档修改后运行：
  - `pnpm check`：通过（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）。
  - `pnpm build:web`：通过（Vite 前端产出正常）。
  - `node --test --test-reporter=dot test/dex-arb-adaptive.test.ts test/dex-fast-pipeline.test.ts test/dex-service.test.ts test/http.test.ts test/varlighter.test.ts web/test/varlighter-arb-form.test.mjs web/test/varlighter-arb-viz.test.mjs`：全部通过。
- 浏览器双视口（`1280×900` 与 `390×844`）已在 `node scripts/dev-varlighter.ts`（`127.0.0.1:4752` 与修复循环/仪表居中后的 `127.0.0.1:4753`）完成全面实测（0 console error / pageerror / CSP violation、0 整页横向溢出、闲置零重复请求、悬停联动与自适应回测轨迹验证；详情见 [frontend.md](../frontend.md)）；后续 R2 仅补充了 3 项小幅 UI/SVG 健壮性收口并通过上述类型检查、构建与单测。

未运行：

- 本地全仓 `pnpm test`、Linux 安装脚本 / `systemd` 与 `test/read-token.test.ts` 第 264 行 POSIX `0o600` 文件权限断言（本机为 Windows NTFS，第 264 行受平台权限模型限制报 `438 !== 384`，功能测试通过；Linux CI 上将完整验证全仓测试、POSIX 权限与 Ubuntu 构建/安装检查）。
