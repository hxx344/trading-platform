# Apyx 历史插针参数适配与实时净值金库护栏推荐 独立 R3 审查记录

2026-12-09，**R3 高风险**（Apyx Morpho 循环贷默认回归退出线、按 Morpho 市场区分的折价下限与默认策略预设、链上静态护栏默认值及 CoW/循环贷部署台与 Owner 操作台实时净值护栏推荐）。方案、影响面与回滚前置步骤见 [docs/apyx.md](../apyx.md) §18。

- **提交范围**：`d4271f29..c64ae174`（`9f3fcb56` 功能基线，`c64ae174` 首轮审查修复）
- **回滚版本**：`v0.223.1`（若升级后曾为 `apyusd-apxusd` 保存过 `minDiscountPct < 4`，回退前须先把该项调回 `≥ 4%` 并保存，或离线调整 `apyx-flash-loop.sqlite` 表 `fl_config.config_json`，避免旧版启动校验拒绝加载）

## 首轮独立 R3 审查（`d4271f29..9f3fcb56`）

结论：`P0=1、P1=3、P2=3、P3=0`。

已核实无问题的关键路径：

- 跨市场精度与单位隔离：`defaultFlashLoopGuardConfigForMarket` 对 `apyusd-usdc`（6d）与 `apyusd-apxusd`（18d）的 `scaleLoan` 缩放准确，`setMarket` 前后端额度解析与编码一致。
- CoW 卖单开关保护：`DEFAULT_VAULT_GUARD_CONFIG_V3`、`DEFAULT_VAULT_V3_GUARD_DRAFT` 及 `recommendCowVaultGuardDraft` 均默认保持 `allowSellOrders=false`、`allowSecondarySellOrders=false`，不静默打开冷钱包卖单权限。
- 前后端策略配置校验一致性：`src/apyx/flash-loop-types.ts` 与 `web/src/apyx-flash-loop-form.ts` 共用 `getFlashLoopMinDiscountMin`，对 `apyusd-usdc`（4–40%）、`apyusd-apxusd`（3–40%）与 `targetExitCrRatioPct`（85–105%）边界完全一致；引擎衍生计算（MEV-Share Backrun、大脱锚短冷却）在 `minDiscountPct = 3%` 下无下溢。
- 部署台禁用副标的隔离：`ApyxVaultDeployPanel.tsx` 在 `enableApyUsd=false` 时强制归零副标的护栏与开关；改动 TSX 保持零内联 `style=` 与完整 CSP 门禁。

发现与处理：

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P0 | `apyusd-apxusd` 允许保存 `minDiscountPct < 4`（预设 `3.5%`）到 SQLite，但文档未写明回滚至 `v0.223.1` 的前置步骤（旧版 `validateFlashLoopConfig()` 全市场强制 `>= 4`，直接回退会导致启动失败）。 | 已修：在 `docs/apyx.md` §18 明确写出回滚前置步骤及离线库表路径（`apyx-flash-loop.sqlite` `fl_config.config_json`）。 |
| P1 | 未启用 `apyUSD` 副标的的 v3 CoW 金库在 Owner 操作台点「按当前 CR/净值推荐护栏」会把 `0/0` 覆写为非零值，链上 `setGuardConfig` 直接 revert。 | 已修：`recommendCowVaultGuardDraft` 新增 `hasSecondaryBase?: boolean` 并识别 `base` 禁用态；`ApyxVaultOwnerPanel.tsx` 透传 `v.secondaryBaseMatches`，`ApyxVaultDeployPanel.tsx` 透传 `enableApyUsd`。 |
| P1 | `ApyxFlashLoopTab.tsx` 中「目标 Morpho 市场」`<select>` 与「应用当前市场推荐」直接调用 `setDraftState`，漏增 `editSeqRef.current += 1`，破坏 L089 乐观锁。 | 已修：`mutateDraft` 扩展支持函数式更新并统一自增 `editSeqRef.current`，两处均改走 `mutateDraft`，并为市场 `<select>` 补充 `disabled={busy !== null}`。 |
| P1 | `recommendFlashLoopGuardDraft` 在 `base` 关闭紧急低卖价（`emergencyLtvBps: '0'`）时仍写入 `< minSellPrice` 导致校验失败；极低参考价 `0.084` 因浮点 `0.21 - 0.20 < 0.01` 误入 fallback。 | 已修：识别 `emergencyFloorAllowed`，禁用态在推荐与回退分支均保持 `emergencyMinSellPrice === minSellPrice`；改用整数分上下界防浮点精度误差，开启态约束 `emgCents <= maxBuyCents`。 |
| P2 | `ApyxLoopVaultPanel.tsx` 在 `setMarket` 填入自定义未知贷款币时，`targetMarketKey` 回落到 `pinnedMarket.key` 误复用原市场预言机参考价。 | 已修：区分 `recognizedSetMarket` 与回落值，仅当目标为已识别的 `USDC`/`apxUSD` 且与 `liveMarketKey` 一致时复用参考价。 |
| P2 | `recommendCowVaultGuardDraft` 副标的分支漏了 `cr <= 1.2` 上限校验，且显式 `vaultVersion: 2` 搭配 v3 `base` 时误判为 v3。 | 已修：复用 `crValid` 并限制 `vr <= 20`；`input.vaultVersion` 显式优先，v2 返回纯净 4 字段草稿。 |
| P2 | 缺少上述边界与失败路径回归单测。 | 已修：在 `test/apyx-flash-loop-page.test.ts` 与 `test/apyx-vault-deploy.test.ts` 补齐全部回归用例。 |

## 二轮增量复审（`9f3fcb56..c64ae174`）

结论：首轮 7/7 项问题全部闭环，共享契约直接调用方及对应测试均已核验无回归。**新发现：`P0=0、P1=0、P2=0、P3=0`**，满足 R3 合并门槛，同意放行。

## 已运行验证

- 类型检查：`pnpm check` 通过。
- 前端构建：`pnpm build:web` 通过（1.40s，`ApyxVaultDeployPanel` 维持独立懒加载分片，零内联样式）。
- 单元测试：
  - 修复后最新代码运行：`node --test --test-reporter=dot test/apyx-flash-loop-page.test.ts test/apyx-vault-deploy.test.ts test/apyx-page.test.ts test/apyx-flash-loop-codec.test.ts test/apyx-flash-loop-infra.test.ts`（84 项全部通过）。
  - 基线阶段已运行且涉及源码未再改动：`test/apyx-flash-loop-engine.test.ts`、`test/apyx-cow-eip712.test.ts`、`test/apyx-kyber-eip712.test.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx.test.ts`、`test/apyx-abi.test.ts`、`test/apyx-kyber-engine.test.ts`、`test/apyx-l205-hedger.test.ts` 及 `test/apyx-exec.test.ts`（`--test-name-pattern "审计 P1/P2/P3"`）全部通过。
- 真实无头 Chrome 浏览器验收（1280×800 与 390×844，零横向溢出、零 CSP 报错、零内联 `style=`）：
  - `node --test --test-reporter=dot web/browser/apyx-vault-binding.test.mjs web/browser/apyx-vault-deploy.test.mjs`（8/8 通过）。

## 未运行（交由 Ubuntu CI）

- `pnpm test` 全量 6 分片测试及 Linux 安装 / systemd 验收，随原子推送至 `main` 与发布标签自动在 Ubuntu CI 运行。
