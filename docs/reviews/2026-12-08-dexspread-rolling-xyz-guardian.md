# 审查记录：薄边际连续净库存滚动套利、XYZ 独立子账户与跨所保证金守卫（第 67 节）

- **日期**：2026-12-08
- **等级**：R3（涉及跨所实盘开平仓状态机、Hyperliquid `xyz` 独立子账户凭据与签名隔离、跨所保证金率自动减仓 Guardian、资产账本去重与前端配置/凭据页面）
- **审查方式**：双轨高深度独立只读首轮审查（后端与状态机 / 凭据账户资产与前端，均使用 `pro` 档）→ 全量修复 1 P0、8 P1、7 P2 并补齐失败路径回归测试 → 独立只读二轮增量复审（轻量高速 `flash` 档，覆盖全部修复差异与 5 个共享契约调用点）通过
- **回滚版本**：`v0.221.0`（`454bee40`；若已录入 `xyz` 独立实盘凭据，回滚前须先平清 `xyz` 持仓并在实盘准备页移除 `xyz` 凭据）
- **改动范围**：38 个代码与测试文件（新增 `src/varlighter/margin-guardian.ts`、`test/dex-margin-guardian.test.ts`、`test/dex-rolling-inventory.test.ts`，修改 `src/varlighter/*`、`src/dex/keys*.ts`、`src/asset/{dex-spread,sync}.ts`、`web/src/varlighter/*`、`scripts/dev-varlighter.ts`、`scripts/test-durations.json` 及对应测试）

## 问题与处置

### 首轮双轨 R3 审查结论（去重后 1 P0、8 P1、7 P2，已全部修复并闭环）

- **[P0-1][已修复并复审闭环] Hyperliquid `unifiedAccount` 与 `separate` 保证金池聚合与 `marginUsed` 失真**
  - **位置**：`src/varlighter/margin-guardian.ts`
  - **处置**：按 `accountMode === 'unifiedAccount'` 与 `separate` 区分保证金池计算口径，修正双模式 `marginUsed` 合并失真，避免共享池重复计入或错误触发减仓；在 `test/dex-margin-guardian.test.ts` 新增双模式回归断言。

- **[P1-1][已修复并复审闭环] `marginGuardian` 漏控 `config.enabled`、`setPairMode` 漏调用 `syncConfig`、修改阈值未递增 `configEpoch`**
  - **位置**：`src/varlighter/engine.ts`、`src/varlighter/margin-guardian.ts`
  - **处置**：Guardian 启停统一门控 `arbConfig.enabled && guardianEnabled`；`setPairMode` 变更后同步 `marginGuardian.syncConfig`；阈值/间隔变更递增 `configEpoch` 避免在途巡检用旧参数执行；补齐测试。

- **[P1-2][已修复并复审闭环] 定期、手动与 Guardian 并发触发 `refreshAccounts` 互相踩写 `readSeq` 导致假 `stale`**
  - **位置**：`src/varlighter/engine.ts`、`test/dex-accounts.test.ts`
  - **处置**：新增 `refreshAccountsCoordinated()` 协调入口供定时轮询、手动 `refreshAccountsNow()` 与 `marginGuardian.refreshAccounts` 复用，保留直接 `engine.refreshAccounts()` 既有单测并发语义。

- **[P1-3][已修复并复审闭环] `poolKey` 在 `arbView().guardian` 与 `liveAlerts()` 中直接暴露 `0x...` 原始钱包地址**
  - **位置**：`src/varlighter/margin-guardian.ts`、`src/varlighter/views.ts`
  - **处置**：对外视图与告警统一以场所标签（如 `entropy+xyz` / `xyz`）替代原始地址，脱敏 `poolKey` 并补齐单测断言。

- **[P1-4][已修复并复审闭环] `pickGuardianUnwindClip` 忽略处于 `closing(revert | rolling_unwind)` 的紧急升级切片**
  - **位置**：`src/varlighter/margin-guardian.ts`、`src/varlighter/engine.ts`
  - **处置**：支持对已在普通 `revert`/`rolling_unwind` 平仓中的高名义额切片执行 Guardian 紧急升级，避免保证金逼近红线时被普通限价平仓卡死。

- **[P1-5][已修复并复审闭环] `accountSource()` 将过期 `dex-keys.env` 的 `xyz` 与 `liveKeys.entropy` 混拼引发地址脑裂**
  - **位置**：`src/varlighter/engine.ts`
  - **处置**：统一实盘与只读账户源优先级，避免旧环境变量中的 `xyz` 覆盖或错配当前 `liveKeys.entropy` 地址；补齐回归测试。

- **[P1-6][已修复并复审闭环] `xyz` 与 `entropy_scalp` 同址冲突检查与账本去重遗漏**
  - **位置**：`src/varlighter/livekeys.ts`、`src/varlighter/accounts.ts`、`src/asset/sync.ts`、`web/src/varlighter/VarLighterAccounts.tsx`
  - **处置**：`setLiveKeys` 禁止 `xyz` 与 `entropy` 或 `entropy_scalp` 同址；账户页与资产账本同步对三者同址统一去重并补齐单测。

- **[P1-7][已修复并复审闭环] `VarLighterLive.tsx` 中 `missing()` 硬编码 `xyz -> entropy`，仅配置独立 `xyz` 时误报缺密钥**
  - **位置**：`web/src/varlighter/VarLighterLive.tsx`、`web/src/varlighter/varlighter-form.ts`
  - **处置**：提取共享辅助函数 `hasLiveKeyForVenue`，在独立配置 `xyz` 时直接视为就绪，未配置时回退检查 `entropy`；补齐前端单测。

- **[P1-8][已修复并复审闭环] `canManualClosePosition` 遗漏 `closing(rolling_unwind)`**
  - **位置**：`src/varlighter/live.ts`、`web/src/varlighter/VarLighterArb.tsx`
  - **处置**：与 `closing(revert)` 对齐放行手动平仓接管，避免滚动减仓在途卡住时无法人工干预。

- **[P2-1..P2-7][已修复并复审闭环] 次要一致性与测试补齐**
  - `engine.ts` `isCloseEvalClip` 覆盖 `rolling_unwind`；
  - `LIVE_LIMIT_RANGES.maxOpen` 上限在前后端与单测统一放宽至 `30`；
  - `setPairMode` 补齐 `xyzSlot.refreshProof`、`accountsView` 修正 `xyzShown`、`keys-setup.ts` 注释与 `docs/dexspread.md` §67.2/§67.4 口径对齐；
  - `scripts/dev-varlighter.ts` 补齐 `previewLiveKeys.set()` 持久化；
  - 补齐上述全部失败路径回归测试。

### 二轮增量复审结论

- **结论**：通过（P0: 0，P1: 0，P2: 0，无回归，无需升级复审）。
- **[P3][登记留痕] `VarLighterAccounts.tsx:197` 共享标签展示细节**
  - **说明**：不影响功能、安全或账本口径，暂不额外重构，后续账户页改版时一并清理。

## 浏览器验收与测试边界

- **本地已运行（变基到 `origin/main` `454bee40` 后全量复跑通过）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - 12 个后端测试文件：`test/dex-margin-guardian.test.ts`、`test/dex-rolling-inventory.test.ts`、`test/dex-arb-adaptive.test.ts`、`test/dex-live.test.ts`、`test/dex-livekeys.test.ts`、`test/dex-keys.test.ts`、`test/dex-orders.test.ts`、`test/dex-accounts.test.ts`、`test/asset-dex-spread.test.ts`、`test/dex-spread-hotpath.test.ts`、`test/dex-service.test.ts`、`test/architecture.test.ts`（全部通过；`dex-service.test.ts` 中少量 Linux 专属信号/权限子用例在 Windows 自动跳过）
  - 2 个前端单测文件：`web/test/varlighter-arb-form.test.mjs`、`web/test/varlighter-form.test.mjs`（全部通过）
  - 独立浏览器验收（`scripts/dev-varlighter.ts` `http://127.0.0.1:4749`，覆盖 `1280×800` 与 `390×844`）：验收 `#/varlighter/arb`、`#/varlighter`、`#/varlighter/ready`、`#/varlighter/accounts`，校验非法表单拦截、`thin_edge` + `rolling` + 12 切片 + Guardian（`75% / 65% / 30s`）保存 HTTP 200 并刷新持久化、0 `console.error` / 0 `pageerror` / 0 CSP 违规、无页面级横向溢出。
- **交由主线 Linux CI 验证**：
  - 完整 `pnpm test` 全部 6 分片、2 组 `web-browser`、`install` 8 分片及 Windows 跳过的 Linux 平台行为（本机不启用 WSL，以 GitHub Actions Ubuntu runner 结果为准）。
