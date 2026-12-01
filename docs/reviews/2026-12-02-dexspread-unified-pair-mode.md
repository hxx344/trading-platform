# DEX 价差配对策略模式统一收口与三页列表去冗余审查

2026-12-02，R3（将分散在「价差总览 / 标的详情」「自适应套利」「实盘准备」三处的重复勾选列表收口为统一单接口 `POST /api/varlighter/pair-mode` 与价差总览主入口分段策略开关，含双行情流 `关 | 自适应 | 普通`、Var 腿 `关 | 仅采集`、规格待确认弹窗合并、实盘总开关开启时确认与自动联动实盘白名单、`live.ts`/`engine.ts` 两阶段 SQLite 原子落盘、自适应页示波器快捷条收口、实盘页「当前实盘配对」只读摘要与旧配置过渡提示，以及 `StateRow`/`orphans`/`readiness`/`pull.ts` 口径同步修复）。基线 `7ba9736`（`v0.145.0`），目标发布 `v0.146.0`，回滚版本 `v0.145.0`（未修改 SQLite 表结构，保留已有 `POST /settings`、`POST /arb/config` 与 `POST /live/settings` 端点及兼容键值，可直接回退至 `v0.145.0`）。

范围（相对 `7ba9736` / `origin/main`）：

- 后端与工具：`src/varlighter/{arb-adaptive,engine,live,views}.ts`、`src/dex/host.ts`、`tools/varlighter/pull.ts`
- 前端与样式：`web/src/varlighter/{ArbAdaptivePanel,VarLighterArb,VarLighterDetail,VarLighterLive,VarLighterPage,VarLighterReady}.tsx`、`web/src/varlighter/{varlighter-arb-form,varlighter-form}.ts`、`web/src/varlighter/varlighter.css`
- 预览、单测与文档：`scripts/dev-varlighter.ts`、`test/dex-arb-adaptive.test.ts`、`web/test/{varlighter-arb-form,varlighter-form}.test.mjs`、[dexspread.md](../dexspread.md) 第 41 节、[frontend.md](../frontend.md)、本审查记录

两轮独立只读审查（每轮新开只读 `research` 子代理，上下文隔离；第 2 轮确认第 1 轮全部 `1 P0 / 3 P1 / 3 P2 / 2 P3` 已彻底闭环，结论为 **`0 P0 / 0 P1 / 0 P2 / 1 P3`**，达到 R3 合并门槛）：

1. **第 1 轮（相对旧基线 `5c80871` 全量审查）**：结论为 **`1 P0 / 3 P1 / 3 P2 / 2 P3`**（未过 R3 门槛）。
2. **第 2 轮（快进变基至 `origin/main` `7ba9736` 并逐项修复后的复审）**：确认第 1 轮全部问题均已真实关闭，达到 **`0 P0 / 0 P1 / 0 P2 / 1 P3`**；新增 1 项低级别 P3 提示（多场所启动初期单一目录率先就绪时的短暂白名单提示条），因已加弹窗二次确认明列条目且不造成静默误删，经评估接纳登记、不修改已定版前端代码。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P0 | 工作树仍以 `5c80871`（`v0.144.1`）为基线，而 `origin/main` 已发布 `v0.145.0`（`7ba9736`）并占用 `docs/dexspread.md` §40、修改 `src/varlighter/{live,orders}.ts` 与 `test/dex-arb-adaptive.test.ts` | **已修**：fast-forward 合入 `origin/main`（`7ba9736`），保留 §40 与 `v0.145.0` 全部单测；本次文档调整为 `## 41.`、目标版本 `v0.146.0`、回滚版本 `v0.145.0` |
| R1 P1-1 | `setPairMode` 在外层 `store.writeLiveTransaction` 事务 `COMMIT` 前即通过 `trader.update()` 提前覆写 `liveTrader` 内存态并触发 WS/缓存副作用，磁盘提交失败时内存与磁盘状态分裂 | **已修**：`src/varlighter/live.ts` 新增两阶段 `prepareUpdate()`（拆分为事务内仅写库的 `write()` 与提交成功后发布内存/事件的 `apply()`）；`src/varlighter/engine.ts` 新增 `stageLiveSettings` 与 `setPairMode` 的 `COMMIT` 后内存提交顺序；`test/dex-arb-adaptive.test.ts` 新增模拟 `COMMIT` 失败抛错回归测试验证 `engine`、`liveTrader` 内存与 SQLite 三方严格一致回滚 |
| R1 P1-2 | `VarLighterDetail.tsx` 以 60 秒轮询的 `data.params.enabled` 搭配 5 秒轮询的 `view.settings.revision` 提交 `settings`，外部刚切换策略模式后点击「保存为策略参数」会绕过 409 并静默覆盖 | **已修**：`VarLighterDetail.tsx` `ParamsPanel` 的 `enabledNow`、`parsed`/`savedParsed`、`save()` 与自动配置 `<Badge>` 统一改用同源 `StateView`（`view.settings` / `viewRef.current.settings`），并于弹窗前快照 `revision` 与 `liveOn` |
| R1 P1-3 | `VarLighterReady.tsx`「规格核对」仅按 `row.enabled` 禁用「撤销确认」，未拦截运行中的自适应（`row.arb`）`review` 配对；「手动配对」列表亦漏判 `row?.arb` | **已修**：`IdentityPanel`（第 267 行）与 `PairsPanel`（第 197、200 行）补齐 `row.arb` 徽标与禁用保护；后端 `updateSettings` 维持 `test/varlighter.test.ts:1542` 既定契约，开仓由 `eligible` 兜底拦截 |
| R1 P2-1 | 确认弹窗返回后才读取 `revision`、`VarLighterArb` 缺 `revision` 与弹窗后开关复核、部分写操作在 `onChanged` 未完成前即释放 `busy` | **已修**：`VarLighterPage.tsx`、`VarLighterArb.tsx`、`VarLighterDetail.tsx`、`VarLighterLive.tsx`、`VarLighterReady.tsx` 统一在弹窗前快照 `baseRevision`/`liveOnBefore`、确认后复核 `liveOn`，并将关联刷新 `await` 纳入 `write.run` 异步 `work`（`.catch(() => {})` 防掩盖成功提示） |
| R1 P2-2 | `VarLighterLive.tsx` 目录未就绪时 `view.candidates` 为空，可能误把有效白名单归入遗留项并在无确认下清理；「纳入实盘」缺 `confirmSpec` 支持 | **已修**：`VarLighterReady.tsx` 传入 `stateView`，`VarLighterLive.tsx` 以 `catalogReady` 门控并加 `dialog.confirm` 弹窗与键集合复核；「纳入实盘」复用 `pairModeConfirmOptions` 支持规格与实盘双确认 |
| R1 P2-3 | `engine.ts` `state()` 自适应分档取 `arbConfig.clipUsd` 而非 `snap.clipUsd`；`arbView()` `selectedPairs`/`showGate`/汇总统计未受 `arbConfig.enabled` 门控 | **已修**：`state()` 改用 `bucketOf(snap?.ready ? snap.clipUsd : params.notionalUsd)` 且 `snap.ready === false` 时置阈值字段为 `null`；`arbView()` 引入 `activeArbSet` 统一门控并用单测锁定 |
| R1 P3 (2 项) | 总览 `normal` 提示未区分 `auto` 状态；`docs/dexspread.md` 事务边界描述须对齐两阶段提交 | **已闭环**：总览提示简化为「普通策略」，文档第 41 节校准为两阶段 `prepareUpdate` 与 `COMMIT` 后发布 |
| R2 P3 (1 项) | `VarLighterLive.tsx:125-127` 在多场所启动初期单一目录率先完成时，`rows.length === 0` 会使遗留有效白名单短暂出现在带确认的清理提示条中（直至另一目录就绪） | **已知保留**：已受 `dialog.confirm` 弹窗明列条目保护、不会静默误删，保留现有代码以免打乱已通过构建与浏览器验证的版本 |

独立审查确认无误的核心安全边界：

- **只读权限与请求白名单**：`POST /api/varlighter/pair-mode` 挂在 `src/http.ts:1008-1032` 会话鉴权与 `x-pa-executor` 写保护之下，未加入 `src/read-token.ts`；拒绝非对象、未知字段、无效枚举、`var` 腿开启 `adaptive`、`mismatch` 配对、缺 `confirmSpec` 的 `review` 配对与过期 `revision`（`409`）。
- **两阶段原子落盘、并发隔离与减险放行**：`configSaveSeq`、`liveSettingsRevision` 与 `applyLiveSettings` `applicable()` 联合拦截异步 Hyperliquid 代理核验期间插入的过期请求（返回 `409 superseded`）；`mode === 'off'` 传 `skipAgentCheck: true` 保证代理失效/断网时仍可即时停用并移出实盘；未开启 `arbConfig.enabled` 时不覆盖或唤醒历史休眠 `arbConfig.pairs`，`liveSettings.pairs` 严格只做单配对增量同步。
- **前端风控与严格 CSP**：实盘开启下一切新启用/切模式/补纳遗留白名单均触发 `danger` 确认；全部改动文件零内联 `style=` 与 `<style>`。

已运行：

- 源码与测试最终版本运行通过：
  - `pnpm check`：`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，0 错误通过。
  - `pnpm build:web`：Vite 8.2.2 构建通过（`539 ms`）。
  - 12 组定向前后端与工具单测（`node --test --test-reporter=dot test/dex-arb-adaptive.test.ts test/dex-orders.test.ts test/dex-live.test.ts test/dex-spread-hotpath.test.ts test/varlighter.test.ts test/dex-service.test.ts test/dex-keys.test.ts test/http.test.ts test/varlighter-local.test.ts web/test/varlighter-form.test.mjs web/test/varlighter-arb-form.test.mjs web/test/varlighter-arb-viz.test.mjs`）：全部通过（含 R2 复审期间单独复核 `varlighter-form`/`varlighter-arb-form` `28/28`、`dex-arb-adaptive.test.ts` `18/18`、`varlighter`/`dex-service`/`dex-live`/`dex-orders` `216/216`）。
  - 浏览器验收（本地替身服务 `127.0.0.1:4756`，`node scripts/dev-varlighter.ts --port 4756`）：
    - 初轮双视口（`1280×800` + `390×844`）覆盖 `#/varlighter`、`#/varlighter/arb`、`#/varlighter/ready`、`#/varlighter/detail/xyz:NVDA|entropy:NVDA`，验证开关收敛、确认弹窗、跨页停用同步、HTTP `200`、零内联 `style=`、零 console/pageerror/CSP 错误与 `390×844` 下 `380px` 零整页横向溢出；
    - R1 修订后桌面端 `1280×800` 定向复验确认「规格核对」对启用中自适应配对禁用「撤销确认」并在停用后恢复、「手动配对」展示 `自适应` 徽标与禁用删除、详情页保存参数不覆盖当前 `自适应` 模式及三页联动全 `200`。

未运行：

- 全仓 `pnpm test`、Linux `install.sh` / `systemd` 服务迁移升级验收与 `test/read-token.test.ts:264` POSIX `0o600` 权限断言（本机 Windows NTFS 实测 `438 !== 384`，该测试随 GitHub Actions `ci.yml` 在 Ubuntu runner 上完整验证；`readTokenAllows` 对 `/api/varlighter/pair-mode` 的拦截已在 `test/dex-arb-adaptive.test.ts` 通过）。
- 真实交易所账户下的实盘开启状态弹窗切换与实盘白名单热生效。
