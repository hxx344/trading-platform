# R3 审查记录：替换单所 OKX KORU 为 Bitget 50× 跨所四腿 + 海力士保证金护盾（2026-12-24）

- **改动范围**：`9a7b8016..d369a5f9`（基线 `68f7f307` → 修复 `4eded469` → 终修 `d369a5f9`）
- **风险等级**：R3（涉及跨所四腿实盘执行状态机、资金安全护栏、L205 共用账户、Step-Up 与只读令牌边界）
- **回滚版本**：`v0.367.0`（提交 `9a7b8016`）
- **验收环境**：Windows 原生（全程替身与隔离临时 SQLite 库，未触碰真实账户下单、`probes/`、服务器部署或 WSL）

## 合入后补记的逃逸缺陷

原验收未覆盖首腿实成且丢回执、按单边限额跨批执行、调仓误开仓、异步长平仓、交接外仓误认、急停后查撤、全仓保证金增量以及升级残留占用的组合路径。部分旧断言还把空仓调仓和认领外仓当成成功。后续核验与修复见[四腿执行与恢复复核](2026-12-24-exdiv-bitget-koru-recovery.md)，通用经验已补入 L212。原记录保留当时的审核结果。

## 1. 变更摘要

- 完整移除旧单所 OKX `KORU − 3×EWY` 专页与子模块（22 文件，含 `src/exdiv-arb/okx-koru/*`、`ExDivOkxKoruTab`/`OkxKoruPoolPanel`/`OkxKoruPreviews`、`okx-koru-form`/`use-okx-koru` 与旧测试）；保留 `src/crossex/pair.ts`（`gate-okx-koru-1x`）、`src/exdiv-arb/koru-monitor.ts`、`cross-desk` 与其余既有 `exdiv-arb` 页签。
- 新增 `src/exdiv-arb/bitget-koru/{types,store,pricing,accounts,market,clients,order-runner,engine}.ts`（独立库 `exdiv-bitget-koru.sqlite` v1、凭据文件 `exdiv-bitget-koru-accounts.json` v1、23 位 `bk1...` `clOrdId`），复用 `src/live/*` 导出签名/权限/脱敏辅助且不改 `src/live/*` 全局准入规则。
- 接线覆盖 `src/exdiv-arb/{http,module,scheduler}.ts`、`src/service/{exdiv-arb,domain-assembly,l205-wiring,independent-trade-requests,main,native-accounts-assembly,security-wiring}.ts`、`src/security/{step-up,step-up-scope}.ts`、`scripts/dev-exdiv-arb.ts`。
- 新增前端 `#/exdiv-arb/bitget-koru` 专页与测试（`web/src/exdiv-arb/{ExDivBitgetKoruTab.tsx,BitgetKoruAccountsPanel.tsx,BitgetKoruPreviews.tsx,use-bitget-koru.ts,bitget-koru-form.ts}`、`web/test/bitget-koru-form.test.mjs`、`web/browser/exdiv-bitget-koru.test.mjs`）。

## 2. 独立只读审查与闭环记录

### 第一轮独立首审（基线 `9a7b8016..68f7f307`）
- `reviewer-r3-core`：**BLOCK**（P0 × 5 / P1 × 16 / P2 × 8）
- `reviewer-r3-boundary`：**BLOCK**（P0 × 3 / P1 × 3 / P2 × 4）
- 核心关闭项（合入提交 `4eded469`）：
  - **P0 清零（8/8）**：
    1. OKX 多号池轮转前置固化每腿 `accountId`，执行期禁换号且全部参与户经 L205 检查与字典序 UID 锁；
    2. 多腿执行按实际核清 `filledQty` 裁剪对冲量（部成按实际、零成跳过），任一腿成交后后续失败/拒单/未知/追价耗尽必置 `attention` 告警停批（`isolate_faulty` 不裸腿继续）；
    3. OKX 全链路补齐 `ctVal * ctMult` fail-closed 张⇄股十进制换算（下单/持仓/挂单/策略单/详情/成交/盘口/档位）；
    4. `close` 与 `repair(reduce_residual)` 缺失/报错缓存 fail-closed，锁内现读新鲜实仓按 `min(owned, max(0, sameSideRemote - knownPeerOwned))` 封顶；
    5. `reconcile`/`handoff` 禁与 `activeJobId` 并发并取 UID 锁；`reconcile` 仅在 0 未决、`!ledgerBlocked`、凭据可用且 L233 双读 0 挂单 0 条件单后才清 `attention` 与 `isolatedOkxUids`；
    6. `dividendTerms` 前后端字段 1:1 对齐并改为两步确认（编辑清空 `confirmed`，保存后二次确认）；
    7. 预览→执行全参数绑定（`previewId`、`requestDigest`、`expectedTermsRevision`、`expectedTermsHash` + 原参数），`close` 缺参拒单（`400 invalid_close_params`）且 `repair` 必传显式 `mode`；
    8. 前端、`scripts/dev-exdiv-arb.ts` 与浏览器验收 mock 统一 1:1 对齐 `src/exdiv-arb/bitget-koru/types.ts`（零第三套假结构）。
  - **P1 关键关闭项**：account refresh 报错不刷新 `updatedAt`、追价循环重查 L207/`ledgerBlocked`/`stopRequested` 并刷新盘口、`market.stale` 取 `min(effectiveBookAt)`、启动恢复冻结遗留 `running` 任务、`repair(hedge_missing)` 全量开仓风控与投影 `-5%` 护栏、`handoff(sync_remote)` 严校持仓方向、空 `fills` 转 `uncertain`、`feeDelta` 先于 `deltaQty===0` 入账、发单后写盘异常触发 `onLedgerBlocked`、Binance `accountConfig`/`openAlgoOrders` 移除吞错、Bitget/OKX 完整分页、三所 `readBalance`/`mmUsd`/`availableUsd`/`queryOrder` 严校、`saveConfig` UTC+8 校验与 `expectedRevision`、Maker 负返佣 `[-10, 50]` bps、`subject` 跨会话隔离与 in-flight 互斥、`REFUSAL_HINTS` 动态扫描覆盖全部错误码。

### 第二轮独立增量复审（`68f7f307..4eded469`）
- `recheck-r3-core`：**BLOCK**（P0 × 0 / P1 × 4 / P2 × 6）
- `recheck-r3-boundary`：**BLOCK**（P0 × 0 / P1 × 3 / P2 × 3）
- 全部 7 项残余 P1 关闭（合入提交 `d369a5f9`）：
  1. `expectedTermsHash` 移入 `payload.dividendTerms`（前后端与单测/浏览器测对齐）；
  2. 新增 `reserveL205QuotaGroup` / `exdivBitgetKoruReserveQuotaGroup` 单组原子配额预留（单 `group_id`、单边 `moduleNotionalUsd`、释放闭环）；
  3. 预览绑定 `configRevision` 与 `accountId` 摘要，`dividend_terms_changed` 优先于 `preview_stale`，执行固定复验 `snap.preview.totalKoruUsd`，前端开仓表单 3 个配置项改只读明示；
  4. `knownPeerOwnedBySymbol` 随 SQLite `account_positions` 持久化并于启动加载；
  5. `runTask` 将 `anyLegFilled` / `markInvolvedAttention` 提升至 `try` 顶层，发单后写盘异常全量触发 `markLedgerBlocked`，`anyLegFilled || memoryLedgerBlocked` 绝不落 `failed`；
  6. L039 只减无 `remoteOrdId` 补持仓下降反证（`sameSideRemote < add(ownedQty, extQty)`）；
  7. 同步修复 `scripts/dev-exdiv-arb.ts` 漂移、增加单户筛选提示与一键清除、`parseUtc8TimestampMs` 防空格+时区滚月、OKX `readTiers` 乘 `spec.mult`、`handoff` 校验前置至 `markDispatched()` 前。

### 第三轮独立终审（`4eded469..d369a5f9`）
- `final-r3-audit`：**PASS**（**P0: 0，P1: 0**，P2: 5 项非阻断残余/测试缺口）

## 3. 已登记非阻断 P2 待办

1. **纵深防御 `readAssetReadOnlyKeys`**（`src/service/domain-assembly.ts`）：`AssetStore` 暂未暴露 Bitget/OKX 只读 Key 同步读取口，当前传 `() => ({})`；实盘仍由三所远端权限核验强制拦截 `read_only_key_rejected`。
2. **新户首次建仓前 `knownPeerOwned` 播种**（`engine.ts:287`）：无历史 `account_positions` 行的新户若首次建仓崩溃在首轮 post-job refresh 前，`defaultAccountPositionRecord` 未用内存 `knownPeerOwned` 播种。
3. **发单前/异常态 `store.getAccountPosition` 读库异常**（`engine.ts:2493,2736`）：极端读库异常下可能绕过局部 try/catch，仍由 `finally` `upsertJob` 锁停兜底。
4. **`fixedTargetKoruUsd` 2 位小数精度与预留 TTL 续租**：价格微升时 `fixedTargetKoruUsd` 复验可能少 1 步长；L205 预留默认 60s TTL 暂未接 `extendQuota` 续租（超长追价场景可后续补齐）。
5. **非阻断校验与专项单测补缺**：`l205-wiring.ts:1105` 非法腿名义抛错而非返回 `{ blocked: true }`（仍 fail-closed）；`scripts/dev-exdiv-arb.ts` 离线替身未删已用预览与强校非字符串 `expectedTermsHash`；L039 `reduceOnly` 反证、OKX `readTiers` 非 fallback 与 `handoff` 校验前置可后续补独立单测。

## 4. 验证证据（本地 Windows 原生）

- `pnpm check`（含 `tsc --noEmit` 与架构/契约检查 5/5）：通过
- `pnpm lint:ts`（1294 生产 + 568 测试文件）：通过（0 违规，未新增 `as unknown as` / `any`）
- `npx tsc --noEmit -p web/tsconfig.json`：通过（0 错误）
- `pnpm build:web`：通过
- 定向与回归测试（`exdiv-bitget-koru-{pricing,clients,engine,pool,wiring}`、`l205-arbiter`、`read-token`、`security-audit`、`web/test/bitget-koru-form`、`web/test/api`、`web/browser/exdiv-bitget-koru`）：**145/145 通过**（前一基线另含 `exdiv-arb-*`、`lifecycle`、`mcp-readonly`、`workspace-nav`、`web/test/crossex-*` 全绿）
- 无头 Chrome 1280×800 与 390×844 双视口验收（真实 `types.ts` 契约、两步条款确认、预览参数绑定、凭据清零、`busy` 急停、409/503 提示与旧路由回退）：通过（零 CSP 违规、零内联 `style=`、零横向溢出）
- 注：Windows 上被跳过的 POSIX 权限/信号/抽象套接字等行为以 Linux 主线 CI 为准。
