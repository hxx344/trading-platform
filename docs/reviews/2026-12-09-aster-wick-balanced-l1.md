# R3 独立审查记录：Aster 接针均衡扩容与聚焦 L1

- **日期**：2026-12-09
- **风险等级**：R3（新增 C 档中小盘标的、默认配置与挂单档位变更、允许 L2/L3 与 C 档 T1 填 `0` 禁用、动态基差暂停恢复、杠杆设置退避；零数据库 Schema 迁移）
- **回滚基线**：`v0.235.0`（`91d82a2b`）
- **审查提交**：
  - 首轮基线：`9d723a07`（相对分叉基线 `c712709b`）
  - 首轮修复：`b77add4d`

## 1. 首轮高深度独立审查（`c712709b..9d723a07`）

- **结论**：`CHANGES_REQUESTED`（P0: 0，P1: 3，P2: 4，P3: 3）
- **核心边界核验**：零库迁移（`aster-wick.sqlite` 与 `aster-wick-recording.sqlite` 保持 `user_version = 1`），未改动实盘对冲/平仓账本状态机与部署脚本；组件摘要依赖边界与前端 CSP 均满足要求。
- **发现与处置**：
  1. **`[P1-1]` `scanner.ts` `scannedAt` 取值早于深度探测完成导致探测中样本误解暂停**：已修复，改为 `scanStartedAt` 仅用于 `nextFundingTime` 比较，`scannedAt` 在 `await runPool(...)` 深度探测全部完成后取值，杜绝探测前/中 WS 样本覆盖探测后 `basisPaused`。
  2. **`[P1-2]` `quoter.ts` / `engine.ts` 动态基差暂停过期 fail-open、缺对称迟滞与 60–80 币 REST 轮询超 120s TTL**：已修复，引入按扫描纪元锁存的 `dynamicBasisPaused`（`Map<symbol, scannedAt>`），过期或断流保持 fail-closed 暂停，仅在连续 2 次新鲜样本 `<= 0.8 * maxLiveBasisBps` 或新一轮扫描时解除；REST 轮询每批扩至 8 币且经 `pausedBasisCursor` 优先刷新已暂停标的，实盘 Aster WS 断流时降频至 10s。
  3. **`[P1-3]` `types.ts` / `store.ts` 旧库升级静默启用 C 档且 `saveConfig` 局部补丁静默抬高 `tierC.L1`**：已修复，`normalizeWickConfig` 新增 `{ allowLegacyDefaults?: boolean }` 且仅 `store.getConfig()` 传入 `true`；旧库缺 `tierC` 时默认以 `[0, 0, 0]` 禁用 C 档（存量实盘绝不静默扩至薄深度小币），极端 `shrinkTriggerBps=100` 自动抬升仅限该旧库读取路径；正常 `saveConfig` 严格拒绝越界；允许 `tierC.L1 === 0`（要求 L2/L3 同为 0）整档禁用 C 档，`scanner.ts` 跳过 C 档分类，`engine.ts` `scannerConfigChanged` 感知 C 档开关变更触发即时重扫。
  4. **`[P2-1]` `quoter.ts` 提前 `continue` 路径漏计未终结挂单名义额与 `inFlight` 撤单锁存**：已修复，`reconcileAll` 所有提前 `continue` 路径（冷却、归零/超上限、安全边界、步长/最小名义、在途/撤单未终结）均将 `existingOrderNotional()` 计入 `sideNotionalAccum`，并在 `(slot.order || slot.inFlight) && !slot.awaitingCancelTerminal` 时调用 `cancelSlot` 锁存 `pendingCancel`。
  5. **`[P2-2]` `engine.ts` `universeView()` 未刷新动态 `liveBasisBps`**：已修复，`basisSamples` 保存有符号 `rawBps`，经 `getFreshLiveBasisBps()` 实时覆盖展示。
  6. **`[P2-3]` `engine.ts` `ensureLeverages` 缺在途去重与失败退避**：已修复，新增 `leverageInFlight` 与 120s `leverageBackoffUntil`（按 `${symbol}:${leverage}` 维度），`stepOnce` 对全部未确认杠杆标的禁挂的同时仅对非在途、非退避标的发起重试，避免低杠杆上限小币反复冲击接口或饿死其余标的。
  7. **`[P2-4]` 回归测试覆盖缺口**：已修复，在 `test/aster-wick.test.ts` 补齐慢扫描时序、动态暂停 fail-closed 与 0.8x 迟滞、实盘 `L2` 归零未终结撤单上限守恒、旧库默认禁用 C 档、`saveConfig` 严检与即时重扫、杠杆失败退避无饿死等回归测试。
  8. **`[P3-1]` 前端预设按钮在版本冲突时未禁用且未重置 `shrinkTriggerBps`**：已修复，`AsterWickPage.tsx` 在 `hasConflict || write.busy !== null` 时禁用预设按钮，`applyBalancedL1Preset` 同步预填 `shrinkTriggerBps: '25'`。
  9. **`[P3-2]` `docs/aster-wick.md` 回滚说明未涵盖全新安装默认配置**：已修复，明确写出全新安装默认写入或旧库手动保存 `maxSymbols > 50` / A/B 档 L2/L3 为 `0` 时的回滚前置步骤。
  10. **`[P3-3]` `scanner.ts` `excluded.slice(0, 120)` 可能截断 L205 隔离记录**：已修复，按 `l205` → 非 `volume`（深度/身份/规则过滤）→ `volume` 排序后再截断 120 条。

## 2. 二轮独立增量复审（`9d723a07..b77add4d`）

- **结论**：`PASS`（P0: 0，P1: 0，P2: 0，P3: 0；达到合并门槛）。
- **核验结果**：首轮全部 10 项问题逐条核销关闭，未引入新缺陷。

## 3. 验证与未实测项

- **已运行（Windows 原生环境，未使用 WSL）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - `node deploy/component-digests.mjs .`（组件依赖边界通过，OK）
  - `node --test --test-reporter=dot test/aster-wick.test.ts test/aster-wick-feeds.test.ts test/aster-wick-orders.test.ts test/aster-wick-setup.test.ts test/aster-wick-recording.test.ts test/architecture.test.ts`（全部通过）
  - 替身后端浏览器验收（基线 `9d723a07` 覆盖 `1280×800` 与 `390×844` 全流程；修复 `b77add4d` 后复验 `1280×800` 设置页 `C 档 T1 金额 ($, 0禁用C档)` 归零禁用、C T2 联动拒绝、预设重置 `shrinkTriggerBps=25` 与配置保存升级至 `#2`，0 报错 0 横向溢出）
- **尚未在线上实测**：
  - 生产环境真实 Aster 账户 60 币并发 L1 挂单的交易所挂单上限余量、批量设杠杆耗时与 48 小时真实接针成交表现（建议升级后先在影子模式观察并复盘录制数据）。
  - 完整 Linux CI 与安装/systemd 套件（主线原子推送后由 GitHub Actions 执行）。
