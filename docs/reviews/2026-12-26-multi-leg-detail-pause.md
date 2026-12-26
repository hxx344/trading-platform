# 多腿资金费求解展开详情暂停自动刷新与锚定候选边保底独立审查

2026-12-26，R2。变基对齐最新主线 `77e2a517`（`v0.390.3`）后的功能与测试范围 `77e2a517..47e45aad`（变基前首审提交 `7a2dfed8..a6a8029c`，主线 `v0.390.1..v0.390.3` 仅涉 `cap-yt` 与 `varlighter`/`dexspread`，与本批次 7 个文件零重叠）。仅调整纯只读 `#/funding-arb`「多腿求解」子页签在展开行内详情期间的轮询暂停与快照锁定状态机，以及 `solveMultiLegFundingArb` 指定 `anchorSymbol` 时的有界束搜索锚定边保留；零实盘交易写操作、零新增外部网络请求、零 SQLite 表结构或 `localStorage` 结构变更。作者自审后，由隔离作者会话上下文的独立只读审查代理（`750b2870-5f72-49f6-b10f-ed6bdcd42b14`）按 [代码审查标准](../code-review.md) D1–D7 完成审查（**`P0=0, P1=0, P2=0`**，登记 1 项既有背景 `P3`）。回滚到已核验正式版 [v0.390.2](https://github.com/hxx344/trading-platform/releases/tag/v0.390.2)（`bb720039d4efb46ce7c976221496607410c9bb5a`）或同模块上一正式版 [v0.390.1](https://github.com/hxx344/trading-platform/releases/tag/v0.390.1)（`7a2dfed8b3148abf6b44d0a87727abf33c93c0ef`），正式版状态与 8 份锁定签名附件均已核实，无需数据或配置迁移，直接切回即可无损恢复。

## 1. 提交区间与涉及文件（7 个文件）

- **提交映射与变基核对**：首审基线 `7a2dfed8..a6a8029c`，变基至 `origin/main`（`77e2a517`）后为 `47e45aad214bc337b110c73443a0de4361f7d82c`，代码差异与首审版本逐行一致。
- **服务端求解锚定候选边保底（1 个文件）**：`src/funding-arb/multi-leg-solver.ts`。
- **前端展开详情冻结状态机与轮询暂停（2 个文件）**：`web/src/funding-arb/{funding-arb-multi-leg-form.ts,FundingArbMultiLeg.tsx}`。
- **测试套件（3 个文件）**：`test/funding-arb-multi-leg-solver.test.ts`、`web/test/funding-arb-multi-leg-form.test.mjs`、`web/browser/funding-arb-multi-leg.test.mjs`。
- **模块文档（1 个文件）**：`docs/funding-arb.md`。

## 2. 独立审查结论与登记项

独立只读审查结论为 **`P0=0, P1=0, P2=0`**，附 1 项不阻塞既有背景建议：

| 分级 | 位置与观察 | 处置与依据 |
| --- | --- | --- |
| **P3-1** | `web/src/use-live-resource.ts:45`：`isFundingArbKey` 既有前缀列表未显式列举 `/api/funding-arb/multi-leg`。 | 不阻塞，记作 P3 备查。父级 `FundingArbPage.tsx` 始终订阅 `/api/funding-arb/state` 并在模块禁用或未授权时立即卸载 `FundingArbMultiLeg` 子树；且本次 `reconcileMultiLegIncomingSnapshot` 已对 `401/403/404/423` 立即清空 `pinned` 快照与 `expandedId`，不会残留无权限详情。 |

## 3. D1–D7 已核实不变量

- **D1 结果正确性与锚定保留**：未填写 `anchorSymbol`（`anchorIdx === null`）时，`capEdgesPreservingAnchor`、`selectBeamEdges` 及 8 腿 4 所 2-hop 中继路径裁剪均零分支变化原样透传；填写 `anchorSymbol` 时，在不放宽任何 1:1 跨所配平、同所多空对冲波动减震、新鲜度、成本完整性或安全距离硬约束的前提下，在 `byVenuePair` 单所对上限（10）、双所 `mU` 及多所 `cap`/2-hop 剪枝束内保留最佳锚定候选边，防止低费差相关性减震锚（如 `ETH`）在高费差标的费率抖动时被提前截断而导致已展开组合闪断消失。
- **D2 状态、缓存与时效**：展开任一候选组合详情（`expandedId !== null`）且未处于手动刷新或新路径首屏加载时，`useLiveResource` 传入 `intervalMs: null` 暂停 8 秒后台轮询，并在组件状态中按 `(path, view)` 锁定当前快照以拦截已发出的在途迟到响应与浏览器切回前台重拉（L089）；顶部状态栏显式提示「自动刷新已暂停 · 收起恢复」，快照年龄与 `>90s` 陈旧告警继续按锁定快照真实的 `capturedAt` 推进而不伪造刷新时间（L049）；手动点击「刷新求解」「重新求解」「重置求解参数」、修改查询参数或切换类别时立即更新或清空跨路径旧快照（`belongsToCurrentPath` 校验 `res.loading` 与 `res.updatedAt`，杜绝跨查询路径缓存串味）；收起详情后立即恢复 8 秒自动轮询并同步最新快照。
- **D3/D4 失败路径、权限与 CSP**：详情锁定期间手动「刷新求解」若遇到 `502` 等瞬时错误，保留当前已展开详情快照、展示失败告警并将 `manualPending` 复位为 `false`（恢复暂停态，再次手动刷新成功后原位更新）；若收到 `401/403/404/423` 鉴权或禁用错误则立即撤销 `pinned` 与 `expandedId`，默认拒绝陈旧越权展示；前端零内联 `style=`、零新增外部请求、零实盘写入口。
- **D5/D6/D7 验收证据与变更卫生**：新增 15 标的（`ETH` + 14 高费差标的）行情抖动下 8 腿双所/多所锚定稳定保留单测、纯函数状态机 7 场景单测（含在途旧轮询拦截、手动刷新 `502` 失败恢复与重试原位更新、跨路径防污染、切类别解锁与 `401` 立即撤销）以及无头 Chrome `1280×800` / `390×844` 双视口浏览器验收（挂起迟到轮询、快进 20 秒停表核验、标签页隐藏恢复保留、手动刷新原位更新、收起恢复轮询及零横向溢出/零内联样式断言）；模块文档 [funding-arb.md](../funding-arb.md) 已同步回填实际行为。

## 4. 检查结果与未运行项

- **已运行（Windows 原生 PowerShell 5.1，零 WSL）**：
  - `pnpm check`：首审基线与变基至 `v0.390.3`（`77e2a517`）后均通过（`tsconfig.json` + `web/tsconfig.json` + 5/5 架构与源码契约检查）；
  - `pnpm lint:ts`：通过（1363 生产文件 + 628 测试文件，0 违规）；
  - `pnpm build:web`：首审基线与变基后均通过（2453 模块生产构建通过）；
  - 单元与 HTTP 集成测试：`node --test --test-reporter=dot test/funding-arb-multi-leg-solver.test.ts test/funding-arb-multi-leg-http.test.ts web/test/funding-arb-multi-leg-form.test.mjs web/test/funding-arb-form.test.mjs test/web-css.test.ts` —— **27/27 全部通过（0 失败）**；
  - 无头 Chrome 双视口（`1280×800` 与 `390×844`）验收：`node --test web/browser/funding-arb-multi-leg.test.mjs` —— **4/4 全部通过**。
- **未运行项及原因**：
  - 真实交易所线上接口、实盘账户与生产服务器部署：本批次为纯只读求解与前端展示状态机修复，按 `AGENTS.md` 边界不接触实盘与生产环境，服务器升级由用户自行执行；
  - Linux 专项与全量分片 `pnpm test` / `pnpm test:web-browser`：交由正式发布推送后的 GitHub Actions 主线 `ci.yml` 与签名发布 `release.yml` 门禁验收。
