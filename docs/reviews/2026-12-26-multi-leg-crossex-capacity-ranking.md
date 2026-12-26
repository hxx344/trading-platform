# 多腿求解 CrossEx 资金利用率对标与大容量低 ADL 五维优先排序独立审查

2026-12-26，R2。基线对齐最新主线 `99925bc4`（`v0.390.5`），功能与增量修复提交区间 `99925bc4..adeaa381`（首审基线 `3711c7d5`，增量闭环修复 `adeaa381`，共 21 个业务/测试/文档文件）。仅涉及跨模块纯内存只读快照暴露、多腿求解器 CrossEx 同口径资金利用率对比与劣势封顶后置、全链路双通道高容量抗剪枝、五维综合评分及前端/公开只读令牌展示联动；零实盘交易写操作、零新增热路径外部网络请求、零 SQLite 表结构变更。作者自审后，经两轮隔离上下文的物理只读子代理独立审查闭环（首审 `0 P0 / 2 P1 / 2 P2 / 1 P3` → 增量复审 **`P0=0, P1=0, P2=0`**）。回滚目标为已核实正式版 [v0.390.5](https://github.com/hxx344/trading-platform/releases/tag/v0.390.5)（`99925bc47c13be2b5945ac8749297cfcb4ce751f`，含全部 8 份签名附件），无需数据或配置迁移，直接切回即可无损恢复。

## 1. 提交区间与涉及文件（21 个文件）

- **提交映射**：
  - `3711c7d5`（`R1_SHA`）：多腿求解对标 CrossEx 利用率、跨模块零网络快照接入、五维评分与前端展示联动；
  - `adeaa381`（`FIX1_SHA`）：补齐多所拓扑池高容量双通道保底、部分腿缺 OI 短板判空保护、CrossEx 部分覆盖展示提示及观察币估值原子选取与 `store.revision()` 缓存同步。
- **跨模块只读快照暴露（8 个文件）**：`src/vendor/perpetual-fundamentals.{mjs,d.mts}`、`src/service/{remote-monitor,token-regime,domain-assembly}.ts`、`src/monitor/perpetual.ts`、`src/crossex/service.ts`、`src/token-regime/feed.ts`。
- **多腿求解内核、缓存与只读令牌（4 个文件）**：`src/funding-arb/{multi-leg-types,multi-leg-solver,feed}.ts`、`src/read-token.ts`。
- **前端工作区与样式（3 个文件）**：`web/src/funding-arb/{funding-arb-multi-leg-form.ts,FundingArbMultiLeg.tsx,funding-arb.css}`。
- **测试与模块文档（6 个文件）**：`test/{funding-arb-multi-leg-solver,funding-arb-multi-leg-http,token-regime-perps}.test.ts`、`web/test/funding-arb-multi-leg-form.test.mjs`、`web/browser/funding-arb-multi-leg.test.mjs`、`docs/funding-arb.md`。

## 2. 首审问题与增量复核闭环明细

首轮独立只读审查（`99925bc4..3711c7d5`）检出 **0 P0、2 P1、2 P2、1 P3**；增量修复（`adeaa381`）后由全新只读复审子代理定向复核 `3711c7d5..adeaa381` 改动函数、直接调用方及失败路径断言，全部确认闭环（最终 **`P0=0, P1=0, P2=0`**）：

| 分级 | 首审可复现问题与位置 | 增量修复与复核验证（`adeaa381`） |
| --- | --- | --- |
| **P1-1** | `src/funding-arb/multi-leg-solver.ts`：`buildDirectedEdges` 中 `effLevHint` 未纳入高日波动率与 `safetySigma` 压缩，且下游全局拓扑池 `pushBoundedProposal`（`pool4 / pool6Dual / pool6Multi / pool8Dual / pool8Multi`）与 8 腿 4 所二跳池 `pathsByEnds` 仍按单通道 `heuristicScore` 淘汰；在 `>= 4` 家原生永续所多场所对环境下，10+ 高息高波妖币可交叉填满拓扑池挤丢未设锚定的 `BTC + ETH` 组合。 | `effLevHint` 纳入 `standaloneDailyVol * safetySigma` 风险调整与 `lowUtilPenalty`；`pushBoundedProposal`（预留 ~32% 高容量保底配额且总上限不变）与 `pathsByEnds`（保底高容量二跳路径）升级为双通道保底。`test/funding-arb-multi-leg-solver.test.ts` 扩展为 4 家场所 × 17 标的（>290 个纯妖币 4 腿 / >400 个 6 腿候选），验证未填 `anchorSymbol` 时 4 腿 `BTC+ETH` 与 6 腿 `BTC+ETH+SOL` 均不被剪枝且稳居榜首。 |
| **P1-2** | `src/funding-arb/multi-leg-solver.ts`：当部分场所缺失单腿 OI / 24h 成交额（如仅 OKX 有读数、对侧 Lighter 为 `null`）时，`pair.minLegOiUsd`、`quality.bottleneckOiUsd` 误取单侧已知长板读数而非置 `null`，`liquidityComplete` 误判为 `true`，且未知腿被跳过 `maxNotionalToOiPct` 计算。 | 改为全称判空 `allLegsHaveOi` / `allLegsHaveVol`，任一腿缺失时单对与组合短板严格置 `null`、`liquidityComplete = false`；单腿缺 OI 时若有全网 `totalOiUsd` 按保守单所份额估算 `maxNotionalToOiPct`，若全网 OI 亦缺失则置 `null`。新增 OKX 有 OI ↔ Lighter `null` 及 `NEWALT` 缺全网 OI 的失败路径单测验证通过。 |
| **P2-1** | `web/src/funding-arb/funding-arb-multi-leg-form.ts`：`formatCrossExComparison` 在 `crossExMode === 'partial'` 或 L210 滞回带内 `vsCrossExRatio < 1` 但 `!belowCrossEx` 时仍返回绿色正向 `tone: 'ok'` 且未提示部分覆盖。 | 仅在 `crossExMode === 'full' && vsCrossExRatio >= 1` 时返回 `tone: 'ok'`，部分覆盖与滞回带 `< 1.0×` 统一返回中性 `tone: 'muted'` 并附注 `·部分覆盖` / `（部分覆盖）`；表单单测已补齐断言。 |
| **P2-2** | `src/token-regime/feed.ts`：`peekMarketMetrics` 未过滤 `!token.enabled` 与无 `llamaSlug` 的手工 `totalSupply` 链上小币，且多条同 `symbol` 记录跨行半边拼合 `fdvUsd` / `marketCapUsd`。 | 过滤 `!token.enabled` 及 `token.totalSupply !== null && !token.llamaSlug`，同符号多记录按最新 `val.sampledAt` 整组原子替换，并将 `store.revision()` 纳入缓存条件、改用单调递增快照序号；`test/token-regime-perps.test.ts` 新增 3 类失败场景单测通过。 |
| **P3** | `src/funding-arb/multi-leg-solver.ts` 与 `docs/funding-arb.md`：`CROSSEX_RESERVE_RATE` 写为 `0.001`（`0.1%`），与 `src/crossex/pair-pricing.ts` 实际常量 `0.00075`（`0.075%`）存在微小偏差。 | 已统一对齐为 `0.00075`（`0.075%`）并同步更新模块文档。 |

## 3. D1–D7 已核实不变量

- **D1 结果正确性与金融口径**：五维权重 `0.25 + 0.25 + 0.22 + 0.16 + 0.12 = 1.0`；CrossEx 单边有效杠杆基准与原生多腿共用同一杠杆上限、缓冲、安全距离、物理档位及全仓/逐仓规则（含 L210 双重滞回）；`belowCrossEx = true` 总分封顶 `54.9` 并在 `scoreDesc` / `capacityDesc` / `utilizationDesc` 下严格排在非劣势组合之后，`costComplete = false` 总分封顶 `49.9` 在全部 7 种排序下垫底；`fdvUsd ?? marketCapUsd` 回退与缺数置 `null` 生效；原有全局零净敞口、单所同时持多空且对冲减震、类别物理隔离与 L230 同源历史不变量保持完好。
- **D2 状态、缓存、时效与零网络热路径**：`GET /api/funding-arb/multi-leg`（含网页会话与 `public` 只读令牌）全程纯内存同步求解，**0 外部网络请求**；`buildMultiLegView` 缓存键与 `validUntil` 完整绑定基本面、流动性、CrossEx 目录与 TokenRegime 内存快照修订号及 L208 真实源过期时刻；12 所 × 32 标的 × 288 桶全市场求解耗时保持 `< 60ms`。
- **D3/D4/D5 安全、权限、真实入口与 CSP**：`src/read-token.ts` 显式白名单投影全部新增字段，公开只读令牌响应与已登录会话逐字段 `assert.deepEqual` 一致且零私有信息泄露；`domain-assembly.ts` 延迟闭包安全接入 `refs.crossEx` 与 `refs.tokenRegime`；前端零内联 `style=`、严格兼容 CSP，展开详情暂停 8s 自动轮询行为完整保留。
- **D6/D7 测试证据与变更卫生**：代码与文档一致，无 `.only`、无新增 `any` 或 `as unknown as`（`lint:ts` 0 违规）。

## 4. 检查结果与未运行项

- **已运行（Windows 原生 PowerShell 5.1，零 WSL）**：
  - `pnpm check`：通过（`tsconfig.json` + `web/tsconfig.json` + 5/5 架构与源码契约检查）；
  - `pnpm lint:ts` & `node --test test/lint-ts.test.ts`：通过（0 违规，`as unknown as` 15/15）；
  - `pnpm build:web`：通过；
  - 单元、HTTP 与关联模块回归测试：`node --test test/funding-arb-multi-leg-solver.test.ts test/funding-arb-multi-leg-http.test.ts web/test/funding-arb-multi-leg-form.test.mjs test/web-css.test.ts test/read-token.test.ts test/perpetual/fundamentals.test.mjs test/token-regime-perps.test.ts test/funding-arb.test.ts` —— **全部通过（0 失败）**；
  - 无头 Chrome 双视口（`1280×800` 与 `390×844`）验收：`node --test web/browser/funding-arb-multi-leg.test.mjs` —— **全部通过**（含五维拆解、CrossEx 利用率对比、`capacityDesc` 排序、真实后端联调、展开详情暂停轮询、零横向溢出、零内联 `style=`、零 CSP 报错）。
- **未运行项及原因**：
  - 真实交易所线上接口、实盘账户与生产服务器部署：本批次为纯只读求解与展示升级，按 `AGENTS.md` 不接触实盘与生产服务器，服务器升级由用户自行执行；
  - Linux 专项与全量分片 `pnpm test` / `pnpm test:web-browser`：交由原子推送后的 GitHub Actions 主线 `ci.yml` 与签名发布 `release.yml` 门禁验收。
