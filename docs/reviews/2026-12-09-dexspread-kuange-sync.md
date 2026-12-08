# 代码审查记录：一键宽哥实盘 1:1 预设原子同步（R3）

- **日期**：2026-12-09
- **范围**：
  - 涉及文件：`src/varlighter/views.ts`、`src/varlighter/engine.ts`、`web/src/varlighter/varlighter-arb-form.ts`、`web/src/varlighter/VarLighterArb.tsx`、`web/src/varlighter/varlighter.css`、`test/dex-arb-adaptive.test.ts`、`web/test/varlighter-arb-form.test.mjs`、`docs/dexspread.md`
- **风险等级与审查方式**：R3（高风险，涉及 `arb/config` / `commands/v1/arb-config` 跨 `ArbConfig` + `LiveSettings.limits` + `LiveExecSettings` 的单事务原子写与实盘限额/执行参数同步）；首轮高深度只读审查（`pro` 档） + 二轮轻量增量复审（`flash` 档）。
- **回滚版本**：`v0.228.0`（`a5c6f031`，零数据库结构与状态键变更，可直接无损回滚）。

## 审查结论

### 首轮独立审查（`pro` 档）
- **统计**：P0 = 0，P1 = 2，P2 = 3，P3 = 1。
- **问题与处置**：
  1. **[P1] `syncLive.limits` 缺后端只升不降保护且确认框关闭前未复核快照变更**（`src/varlighter/engine.ts:5095-5102`、`web/src/varlighter/VarLighterArb.tsx:214-224`）
     - **处置（已修）**：`buildArbSyncLiveBody` 先按原值经 `stageLiveSettings` 校验类型与范围（阻断负数/NaN/非整数/越界），再对 `perTradeUsd` / `maxOpen` / `slippageBps` 强制执行 `Math.max(current, validated)` 只升不降；前端 `syncKuangePreset` 在 `afterConfirm` 比对确认前后的 `config` / `limits` / `liveExec` 快照，变化则弹窗中止。
  2. **[P1] `inspectKuangeAlignment` 漏检 `l2_band` 自动轨道边界字段**（`web/src/varlighter/varlighter-arb-form.ts:327-366`）
     - **处置（已修）**：抽出 `KUANGE_ARB_BAND_BOUNDS` 供 `applyKuangeIoXyzPreset` 与 `inspectKuangeAlignment` 共用，补检 `minEntryBps`、`maxEntryBps`、`minExitBps`、`maxExitBps`、`fundingWeight`、`maxFundingTiltBps`、`refreshSec`。
  3. **[P2] `syncKuangePreset` 基于脏草稿构造载荷导致保证金守卫草稿可被静默保存或阻断同步，且在途编辑误清 `diverged`**（`web/src/varlighter/VarLighterArb.tsx:191-235`）
     - **处置（已修）**：改为基于服务端基准 `arbConfigForm(snapData.config)` 应用宽哥预设；`done` 中 `editedInFlight` 时保留 `prev.form` 并设置 `diverged: !sameArbForm(prev.form, nextBase)`。
  4. **[P2] 边界加固：`{ syncLive: undefined }` 语义、`Object.hasOwn` 与前端非有限数兜底**（`src/varlighter/engine.ts:5069,5081,5111`、`web/src/varlighter/varlighter-arb-form.ts:280-290`）
     - **处置（已修）**：后端改用 `Object.hasOwn` 拦截 `{ syncLive: undefined }` 与原型链属性；前端 `computeKuangeLiveLimits` 新增 `safeLimitFloor` 拦截 `NaN`/`Infinity`/非正数并对 `maxOpen` 做整数兜底。
  5. **[P2] 缺少 `commands/v1/arb-config` 幂等/回滚与后端只升不降/边界拒绝单测**（`test/dex-arb-adaptive.test.ts`、`web/test/varlighter-arb-form.test.mjs`）
     - **处置（已修）**：补齐 `routeDexTrade` 经 `DexCommandStore` 原子提交、旧 `requestId` 幂等重放不覆盖后续修改、事务回滚返回 `unknown`、后端只升不降、越权/非法输入拒绝及前端边界漂移与非有限数单测。
  6. **[P3] `unknownExecFields` 提示文案与刷新失败回显**（`web/src/varlighter/VarLighterArb.tsx:226,498-499`）
     - **处置（已修）**：修正 `unknownExecFields` 提示文案；二轮复审指出 `live.refresh()` 内部消化异常到 `live.error` 不 reject，清理多余死分支。

### 二轮增量复审（`flash` 档）
- **统计**：**P0 = 0，P1 = 0，P2 = 0**，全部 5 项 P1/P2 修复核验 PASS 且未引入新 P0/P1/P2 问题，清理唯一 P3 死分支后满足合并门槛。

## 已核实内容
1. `store.writeLiveTransaction` 在直调 `arb/config` 与经 `commands/v1/arb-config` 两种路径下均与 `stagedLive?.write()`、`ARB_CONFIG_KEY` 及 `DexCommandStore` 回执处于同一 `BEGIN IMMEDIATE` 事务；写库抛错整体回滚，DB 与 `liveTrader` 内存不留半写。
2. `parseArbSyncLive` + `buildArbSyncLiveBody` 严格白名单拒绝 `on`、`pairs`、`dailyLossUsd`、`maxLeverage`、`guardian*`、未知键、`__proto__` 与 `{ syncLive: undefined }`，并对 `limits` 强制只升不降。
3. 前端参数、对齐检测、两档规模（`$300 / $2,000` 与 `$1,500 / $10,000`）与 `docs/dexspread.md` §68.1 宽哥实盘参数一致；strict CSP（零内联样式）、只读令牌隔离与 L089 脏草稿保护均通过验证。

## 已运行验证
- `pnpm check`：通过（0 TS 错误）。
- `pnpm build:web`：通过（`vite build` 成功）。
- `node --test --test-reporter=dot web/test/varlighter-arb-form.test.mjs test/dex-l2-arb.test.ts test/dex-arb-adaptive.test.ts test/dex-trade-commands.test.ts`：44/44 通过。
- 替身后端 `scripts/dev-varlighter.ts` 浏览器双视口实测（`1280×800`、`390×844`）：初始 5 项差异识别、两档切换、二次确认弹窗、单次原子同步（`POST /api/varlighter/commands/v1/arb-config` 200）、刷新持久化、`#/varlighter/ready` 实盘参数落地且 `live.on` 保持关闭、0 控制台/CSP 报错、0 横向溢出。

## 未运行
- 真实交易所账户实盘下单与 Linux 全仓 CI（推送 main 后由 GitHub Actions 运行验证）。
