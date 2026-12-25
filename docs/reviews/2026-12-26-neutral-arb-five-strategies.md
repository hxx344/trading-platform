# 五套链上中性套利策略、多分片被动做市与跨链热备风控守护（2026-12-26，R3）

2026-12-26，R3。发布基线 `19a45cbc`（`v0.385.0`），功能与修复范围 `19a45cbc..e8b85534`。从 `origin/main`（`19a45cbc43e189c3d7d105fa826f4aa213d904ec`）建立独立工作树与集成分支，先按 `AGENTS.md` 完成 R3 变更前对齐方案落盘（`2c08f2b5`），合流七条无重叠子模块开发分支产出功能基线 `R1_SHA`（`76f43636`），随后经双轨作者上下文隔离独立只读 R3 首审、1280/390 双视口无头浏览器验收、独立 QA 扩面验证及四轮独立增量复审（`FIX1_SHA` `5b39d4bf`、`FIX2_SHA` `282c0972`、`FIX3_SHA` `abc6ce06`、`FIX4_SHA` `e8b85534`），最终双轨达成 **`P0=0, P1=0, P2=0`**。未夹带主工作树或其他分支无关提交。

## 范围与分层

1. **策略 1 — 美股 RWA 休市日历、1:1 映射与 `onlyIsolated` 逐仓强平护栏**：`src/varlighter/{nyse-calendar,model,margin-guardian,engine,views}.ts`、`docs/{dexspread,varlighter,module-index}.md`、`test/varlighter-rwa-isolated.test.ts`。接入 NYSE 法定节假日与半日市提前收盘日历，补齐 9 组 HIP-3 与 Lighter RWA 1:1 映射，在手动配对、`maker` 与 `double-maker` 全入口硬拦截 `SP500/US500/SPY ↔ SPX` 错配及十亿美元市值 vs 每股 `1:1` 裸配；新增 `hl` 主盘与 `para` 目录流解析、`onlyIsolated` 休市开仓有效杠杆 `<= 3.0x` 门禁（`reduceOnly` 按 L084 豁免）及逐仓 `liquidationPx` 强平缓冲巡检（`<15%` 告警、`<10%` 双腿 `reduceOnly` 自动减险、L228 迟滞防抖）。
2. **策略 2 — 跨所资金费 `dualPositive` / `varZeroRwa` 专筛与六大 DEX 原生自动规则**：`src/funding-arb/{strategies,hl-spot,economics,snapshot,feed,portfolio-allocation}.ts`、`src/vendor/perpetual-additional-exchanges.mjs`、`src/native-spread/{funding-guard,rules,records,execution,execution-price,executor-runtime,order-policy}.ts`、`src/live/{hyperliquid,aster}.ts`、`src/read-token.ts`、`web/src/{funding-arb,native-spread}/**`、`docs/{funding-arb,native-spread}.md`、`test/{funding-arb-strategies,native-spread-dex-funding-alo}.test.ts`。新增双边同收 `dualPositive`、零 `loss_refund` 补贴纯资费 `varZeroRwa` 专筛与 Ostium 等外部 RWA 休市冻结报价拦截；放开六大已绑定 DEX `automation.funding`、回本期门禁、每小时 `[00m..04m] UTC` 主动平仓防踩踏冻结（急停/强平/ADL/被动挂单 L084 豁免）、多期负费率退出、已绑定在线场所换腿过滤，以及首腿 `Alo / GTX Post-Only` + 对冲腿 IOC 幂等状态机。
3. **策略 3 — M2 实盘三盘 ALO 做市、动态 BBO 微切片与整点防毒护盾**：`src/varlighter/{entropy-exec,hl-private,maker-types,maker-signal,maker-engine,l2-arb,arb-adaptive,livekeys}.ts`、`src/dex/{host,trade-commands,ipc}.ts`、`src/security/step-up.ts`、`web/src/varlighter/**`、`docs/dexspread.md`、`test/varlighter-m2-alo-shield.test.ts`。贯通 `entropy`（`io`）、`xyz` 与 `hl` 主盘永续 M2 实盘 ALO 状态机、三盘私有流 `tid` 去重与撤单查无待核保护（L039/L091/L212），落地 `15% Top1 / 8% Top3` 动态 BBO 微切片与每小时 `:58:30–:01:30 UTC` 整点资金费防毒护盾（`role=close` 被动减仓单豁免禁挂与闪撤，并按 `computeRoleBaseSkewBps` 同步 `holdRatio` 偏移衰减）。
4. **策略 4 — Lighter `1..4` 子号分片、`litLease` 档位识别与反马丁库存偏置双 Maker**：`src/dex/keys.ts`、`src/varlighter/{lighter-tier,lighter-private,double-maker,orders,accounts,live,live-send,live-recovery,order-bench,engine}.ts`、`web/src/varlighter/VarLighterAccounts.tsx`、`docs/dexspread.md`、`test/varlighter-lighter-shards-double-maker.test.ts`。支持同 L1 钱包 `1..4` 子号轮询开仓（`standard` 合计 `160 tx/min`，`reduceOnly` 豁免本地开仓令牌桶）与平仓/只减/反向配平定向原持仓分片路由，划分五执行器严格无重叠的 48-bit `clientId` 号段，识别 `litLease`/`advanced` 140ms 档位与 LIT 租金缓冲，落地库存偏置双边被动做市及单币 `2%–5%`（默认 `3%`）占净值与全户 `|实仓| + 未成交挂单 <= 1.25x` 潜在杠杆双道硬帽。
5. **策略 5 — HyperCore 91/9 期现合成腿、双腿 ADL 极速只减、HyperLend 热备盾与外部套利反赌狗校准**：`src/funding-arb/hl-spot.ts`、`src/native-spread/adl-guard.ts`、`src/asset/{spot-shield-guardian,service,sources/{evm-rpc,hyperevm-hyperlend,aave-health}}.ts`、`src/service/domain-assembly.ts`、`src/service/analytics/external-arb/{hyperliquid-sync,lighter-sync,variational-pool-sync,attribution,store,service}.ts`、`web/src/{asset,analytics}/**`、`docs/{asset,analytics}.md`、`test/{asset-hyperlend-spot-shield,analytics-external-arb-calibration}.test.ts`。接入 `hl-spot`/`hl-staked` 91/9 期现资本分母与大额空头 HL+Lighter 50/50 抗 ADL 分仓建议；原生跨所与 M2 双腿捕获盈利空腿被动 ADL 后极速触发对侧三档保护限价 `reduceOnly` IOC（兼容 `hedge` 双向持仓、OKX 面值折算、剥离 `native_manual_positions` 手动多头底仓与原始多头同口径跌落判定）；资产账本新增 HyperEVM `HyperLend` E-Mode 内生对冲识别与 `Aave v3` + `Spot USDC` 双层迟滞告警；绩效归因隔离库新增 HL 全子树期现校准与全 HIP-3 子盘 `frontendOpenOrders` 马丁标注、Lighter `2^48-k` 子号合并与 `staking_pnl` 剥离、Variational EIP-1167 `SettlementPool` 自动发现。

## 独立只读审查与多轮增量复核结论

审查全程隔离作者会话上下文，每轮均由全新只读审查代理在分离 `HEAD` 上核验代码与失败路径测试：

1. **首轮双轨独立 R3 审查与浏览器验收（`19a45cbc..76f43636` -> `FIX1_SHA` `5b39d4bf`）**：
   - **执行与风控锁轨（Track-A）**：检出 P0 3 项（Lighter 多分片平仓/减险未定向回原持仓子号且本地限频桶未豁免 `reduceOnly`、`double-maker` 与 `maker-engine` 48-bit `clientId` 号段重叠、原生 `adl-guard` 硬编码 `one-way` 且缺 `jobs` 查询及手动多头底仓竞态）、P1 2 项（`:58:30–:01:30` `pull` 护盾误撤 `role=close` 减仓单、M2 实盘 HTTP 平仓/解锁路由与 `hl` 主盘凭据回退及 `doubleMaker` 循环互斥缺失）、P2 2 项（`fundingSwitch` 绑定场所过滤接线与跨组件回归）。
   - **数据口径、资金费数学与安全路由轨（Track-B）**：检出 P0 1 项（手动配对、`maker`、`double-maker` 漏接 `pairUnitProblem` 口径拦截）、P1 4 项（新增写路由 Step-Up 高危二次校验未登记、`portfolio-allocation` 期现槽位 BigInt 分母截断与 `estimates=true` 过滤、HL 马丁挂单未剔除 `reduceOnly` / 未扫全 HIP-3 子盘及后续轮次 429/超时未按 L093 降级、资金费详情页切换同所期现腿触发 HTTP 400）、P2 1 项（前端 `acknowledgeAdl` 超时重试复用同一 `RequestIds`）。
   - **双视口浏览器 QA**：检出 P0 1 项（`NativeSpreadPage.tsx` 早退分支后调 `useState` 触发 React `#310`）、P1 1 项（`#/asset` 热备盾 `390px` 隐式网格轨道溢出裁切）。以上在 `5b39d4bf` 全部修复并补齐失败路径测试。
2. **首轮增量复核与扩面回归（`76f43636..5b39d4bf` -> `FIX2_SHA` `282c0972`）**：
   - **Track-B 复审通过（`P0=0, P1=0, P2=0`）**（顺带在 `282c0972` 清理 `docs/analytics.md` 1 处 `/km` 文案 P3）；**双视口浏览器 QA 复验 8 套浏览器回归 44/44 全部通过**。
   - **Track-A 增量深审与 QA 扩面**：检出 P0 2 项（`double-maker` 自结算实仓未入风控下限及宿主 `xyzUnifiedShared` 净值去重/`ACCOUNT_STALE_MS` 门禁、`existingLighterShardPositions` 与 `settledLtByShard` 重复叠加）、P1 2 项（`0 <= holdRatio < 1.0` 下 `checkToxicCancelForOrder` 未同步衰减 `baseSkewBps`、`adl-guard.ts` 未读取 `native_manual_positions` 表剥离手动多头保护量）、P2 1 项（`maker/close` IPC 超时未升至 `35s`），以及 3 项既有套件兼容项（`executor-modules` `spotShield` 投影白名单、`refreshNativePortfolio` 途中 `WriterLostError` 只读中止、`dex-scalp-live` 非 `growthMode` 美股对照夹具）。在 `282c0972` 全部修复。
3. **二、三轮根因与边界增量复审（`5b39d4bf..282c0972` -> `FIX3_SHA` `abc6ce06` -> `FIX4_SHA` `e8b85534`）**：
   - `282c0972 -> abc6ce06` 按根因不变量闭环：为各 `(hlVenue, lighterVenue)` `double-maker` 实例提供分区持久化与全局单调 `allocateDoubleMakerClientId`；持久化三元外部增量锚点并在退出/平清时执行 `foldCloseAnchorsIntoSettled` 代数折叠核销；强制 `hlVenue` 自身独立新鲜快照与 `unifiedAccount` / `separate` 双向对称边界；`executor-runtime` 先 `pruneManualMarks()` 再巡检且 `BaselineSlot` 按 `rawLongQuantity` 同口径算跌落（`native-spread` 与 `maker-signal` 在三轮复审确认 **100% 零残余闭环**）。
   - `abc6ce06 -> e8b85534` 收敛 `engine.ts ↔ double-maker.ts` 最后 4 项跨模块契约：`stepDoubleMakerPair` 统一以 `parseDoubleMakerVenues(pair.pairKey)` 为权威源并在分区 `save` 对 `!owns(pk)` 直接抛错触发发单前回滚（L095/L205）；`closeOnly: true` 平清归零保持 `closeAnchored = true` 防后续拍滞后快照重发，并结合 `lastSettleAt` 与快照引用校验仅在双腿成交后新鲜快照就绪时成对注入（含空分片 `{}` 核销）；移除后台重复预传风险数组、新增 `RiskExposureItem.orderKey` 与 `(venue, normSymbol)` `Math.max` 去重单计；修正 `separate` 模式下同钱包 `entropy_scalp` `io` 实时持仓纳入 `entropy` 上限分子且与 `xyz` 严格隔离。
4. **终轮独立增量复审（`abc6ce06..e8b85534`）**：
   - 全新独立审查员在 `e8b85534` 逐条核验代码、共享契约直接调用方与失败路径单测并亲自执行 `pnpm check` 及 `test/varlighter-lighter-shards-double-maker.test.ts`，确认 **`P0=0, P1=0, P2=0`**，满足 `docs/code-review.md` 第 6 节全部合并门槛。
5. **非阻塞运行边界说明**：
   - 超过 80 子账户的 Hyperliquid 观察地址受公开 `/info` 每分钟权重与单轮并发预算限制，单轮未读完时严格按 L093 标为 `incomplete`（不当作完整净值）并在 30 分钟节流窗口后重试；Arbitrum Variational 工厂合约单窗日志若超出有界二分拆窗上限，保持原区块游标并持续标为 `incomplete` 提示缺口，绝不静默跳块。

## 检查结果、未运行项与回退方案

- **已运行（Windows 原生 PowerShell 5.1，零 WSL）**：
  - `pnpm check`：**5/5** 源码与架构契约通过 + server (`tsconfig.json`) / web (`web/tsconfig.json`) 0 报错；
  - `pnpm lint:ts`：生产文件 **1345** 个、测试文件 **623** 个，**0 违规**；
  - `pnpm build:web`：**2445** 模块生产打包通过；
  - 7 套新增策略与 R3 失败路径套件（均已登记至 `scripts/test.ts`，528 个单测自动发现校验通过）+ 安全审计、DEX 命令、只读令牌、CSS/架构契约及 13 套 `web/test/*.test.mjs`（共 27 文件）：**273/273 全部通过（0 fail）**；
  - `varlighter` / `dex-*` 全关联 10 文件回归套件：**444/444 全部通过（0 fail）**；扩面 `test/executor-modules.test.ts` 全文件、`test/native-spread.test.ts`（153/153）及资产/资金费/绩效归因/回滚预览 10 套既有套件（246/246）全部通过；
  - 原生无头浏览器离线替身双视口 `1280×800` 与 `390×844`：8 套受影响 `web/browser/*.test.mjs` **44/44 全部通过**，五大策略新增面板 12 张双视口截图核验零横向溢出、零内联 `style=`、零 CSP 违规。
- **未运行项及原因**：
  - 真实交易所私钥实盘下单、Variational 凭据桥、`probes/` 与真实外部归档 RPC 压测：按 `AGENTS.md` 安全与权限边界严格禁止在验收中使用，全部通过本地确定性替身与失败注入完成；
  - 全量 `pnpm test` 与 Linux `systemd` 安装激活专项：由正式推送后的主线 `ci.yml` 执行。首次发布尝试 `v0.386.0`（`3a778710`，`ci.yml` `51825248308`）中 9 组 `platform-systemd`、5 组 `install`、5 片 `web-browser`、2 组 `watch` 与 `check` 全部一次通过，门禁在 `test (4)` / `test (5)` 正常截获 3 项非生产代码测试/基准夹具兼容断言（`scripts/test.ts` 在无 `package.json` 隔离沙箱下的必测存在校验、`test/mcp-bridge.test.ts` 新增 `funding_arb` 默认查询字段期望、`scripts/bench-audit-100x.mjs` 对齐 `v0.345.1` 12 永续场所 `792` 对离线基准口径）；按 `docs/release.md` 保留已推标签 `v0.386.0`，在 R1 测试夹具提交修复并验证后以 **`v0.386.1`** 正式发布。服务器升级部署由用户自行执行。
- **回滚版本与步骤**：
  - 回滚目标版本：已核实有正式签名与完整安装附件的 **[v0.385.0](https://github.com/hxx344/trading-platform/releases/tag/v0.385.0)**（`19a45cbc43e189c3d7d105fa826f4aa213d904ec`）。
  - 数据库双向兼容性：本次 SQLite 仅采用 `CREATE TABLE IF NOT EXISTS native_adl_incidents`、隔离库 `analytics-external-arb.sqlite` 追加校准表及键值状态表新增键，**未递增任何 SQLite `user_version` 或破坏性 `MIGRATIONS` 版本号**，原生自动规则新增字段经降级信封回退为 `review` fail-closed，与 `v0.385.0` 保持前向与后向兼容。
  - 回退操作顺序：先在工作台停止启用新特性的原生 DEX 资金费规则、M2 实盘 ALO 做市与双边被动做市，在各交易所核实结清在途挂单、待核原单与双腿实仓并备份 SQLite 数据目录，再切回 `v0.385.0`。
