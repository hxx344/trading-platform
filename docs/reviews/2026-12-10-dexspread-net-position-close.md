# DEX 价差实盘持仓按标的合并净仓位展示与原子一键平净仓审查记录

- 日期：2026-12-10
- 功能基线（R1_SHA）：`8afbd476`（`feat(varlighter): 实盘持仓按标的合并净仓位展示与原子一键平净仓`）；首轮修复（FIX1_SHA）：`3a520362`（`fix(varlighter): 修复一键平净仓零成交统计、凭据 fail-closed 与 drive 陈旧引用并发`）
- 范围：`src/varlighter/live.ts`、`web/src/varlighter/{varlighter-form.ts,dex-trade-requests.ts,VarLighterLive.tsx,VarLighterPage.tsx,varlighter.css}`、`scripts/dev-varlighter.ts`、`test/dex-live-net-close.test.ts`、`web/test/{varlighter-form.test.mjs,dex-trade-requests.test.mjs}`、`docs/dexspread.md`
- 等级：R3（涉及实盘平仓交易命令 `live-close` 与 `live.ts` 协调平仓状态机 `cross_unwind`；零 SQLite DDL 改动、无新增 HTTP 路由）
- 审查方式：作者自审；独立只读审查子代理（主模型 `inherit`）首轮审查 `3c70404b..8afbd476`；修复后新开只读审查子代理（`flash`）对 `8afbd476..3a520362` 执行二轮增量复审
- 回滚版本：`v0.250.0`（`3c70404b`）。等待在途手动 `cross_unwind` 载体单结算完成（通常 `< 2s`）后原地回退，零配置与数据库迁移

## 结论

二轮增量独立复审通过：**P0 = 0、P1 = 0、P2 = 0、P3 = 0**，达到 R3 合并门槛。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P1 | `src/varlighter/live.ts` `settleL2NetExec` 在手动一键平净仓 IOC 两腿均 0 成交时因 `orders.length > 0` 跳过 `deleteLive`，将瞬态反方向载体单落库为 `closed / not_filled` 幻象行并调用 `noteFirstLegMiss` 与 `summary.add`，污染开仓未成交率并可能误触发非 `l2_band` 配对 `missPauseCount` 熔断 | 在 `settleL2NetExec` 引入 `skipOpenStats = isManual && !traded`，放宽 `store.deleteLive` 为 `(noOrdersEverSent || skipOpenStats) && store.deleteLive` 同事务删除载体、转切片进 `closing (manual)`，不写 `COOLDOWN_KEY`/不调 `noteFirstLegMiss`/`summary.add`；无 `deleteLive` 兜底同样跳过开仓统计与冷却（`3a520362`），并补非 `l2_band` `missPauseCount=1` 回归测试，复审确认已关闭 |
| P1 | `src/varlighter/live.ts` `close({ symbol, direction, ids })` 未在校验阶段拒绝 `bindingProblem(pos, keysNow) !== null`，而是落入 `fallbackBatchClosing()` 返回 `200 OK`，随后 `advance()` 将切片转 `stuck` 并触发 `halt()` | 在 `rawIds` 校验循环内提前读取 `keysNow` 并逐片执行 `bindingProblem(pos, keysNow)`，覆盖单片与多片，不合法立即抛 `LiveError('busy', bindErr, 409)` 零写入不 `halt`（`3a520362`），并补凭据失配与完全缺失 409 回归测试，复审确认已关闭 |
| P2 | 启动期孤儿 `closingBy` 自愈（`L423`）漏掉 `&& position.closeReason !== 'manual'`（未与 `advance()` 对齐）；`close()` 构造 `lockedCopies` 未清零 `tries / retryAt / waitSince` | 启动期自愈补齐 `&& position.closeReason !== 'manual'`；`lockedCopies` 显式复位 `tries = 0; retryAt = 0; waitSince = null;`（`3a520362`），复审确认已关闭 |
| P2 | `test/dex-live-net-close.test.ts` 缺少非 `l2_band` 0 成交、凭据失配 409、载体 `stuck` 后 `dismiss`、`closing(revert/rolling_unwind)` 带 `partialClose` 升级以及跨精度/`ratio !== 1` 用例 | 补齐全部 4 组 R3 回归用例（共 10 组测试全部通过），复审确认断言真实有效 |
| P2 | `docs/dexspread.md` 76.2 写了过时的「并登记 `scripts/test.ts`」，且 `76.4 验证` 尚待回填 | 76.2 改为「`scripts/test.ts` 自动发现」（`3a520362`），本提交同步回填 `76.4 验证` |
| P3 | 构造 `carrier` 时仅透传 `firstTarget.a/b.code`，若历史切片缺 `code` 且目录移出可能影响孤儿恢复 | 改为 `firstTarget.a.code ?? aInfo.symbol` 与 `firstTarget.b.code ?? bInfo.symbol`（`3a520362`），复审确认已关闭 |
| P3 | `.vl-table tbody tr.vl-pos-carrier td.vl-stick` 使用半透明 `var(--info-soft)`，横向滚动可能透出底层文字 | 改为不透明主题变量 `var(--surface-2)` 与 `:hover` `var(--surface-3)`（`3a520362`），复审与无头 Chromium 验收确认无异常 |
| 顺带根治（并发超卖） | 新增并发回归测试暴露：`drive()` 同步遍历 `[...active.values()]` 对象快照，在 `await advance(otherPos)` 期间若并发 `close()` 用 `structuredClone` + `active.set(id, copy)` 替换了条目，`drive()` 恢复后仍推进旧引用（带旧 `partialClose`），导致旧对象与新对象双倍发单超卖 | `drive()` 改为遍历 `[...active.keys()]` 并按 `active.get(id)` 实时取最新对象，`advance()` 循环入口与 `finally` 保存前均核对 `active.get(position.id) === position`（`3a520362`），复审确认无副作用且顺带杜绝载体 `deleteLive` 后在 `finally` 被误写回库的隐患 |

## 已核实关键不变量

- 账目与敞口守恒：手动 `cross_unwind` 汇总单经 `planL2NetAllocations` 尾差收口后 100% 守恒拆分成交金额与手续费，`selfExpected()` 在锁定旧切片期间扣除锁定敞口、避免重复计数；前端合并主行使用剩余名义/剩余量加权均价与净浮盈汇总，`l2NetExec` 载体单独立渲染不重复叠加。
- 并发与幂等：`afterConfirm` 在弹窗确认前重校验切片集合防漂移；后端沿用 `dexCommand('live-close', ...)` 单条 `requestId` 幂等与 `command-store` 原子回执回滚；`stuck` 子行默认展开且折叠不隐藏，载体 `stuck` 时禁止单独 `dismiss` 子切片、`dismiss(carrier)` 一键原子结清。
- 安全与兼容：前端 strict CSP 零内联 `style=`；新版前端请求旧版 `v0.250.0` 后端返回 `404` 安全失败；回滚至 `v0.250.0` 零迁移。

## 已运行

- `pnpm check`：通过。
- `pnpm build:web`：通过（820ms）。
- `node --test --test-reporter=dot test/dex-live-net-close.test.ts test/dex-l2-net-flip.test.ts test/dex-live.test.ts test/dex-trade-commands.test.ts`：全部通过。
- `node --test --test-reporter=dot web/test/varlighter-form.test.mjs web/test/dex-trade-requests.test.mjs`：全部通过（28/28）。
- 无头 Chromium 双视口端到端验收（`dev-varlighter.ts --port 4791 --with-positions`，1280×800 / 390×844）：通过（`deskOverflow: 0`, `mobileOverflow: 0`, `cspCount: 0`, `errorCount: 0`）。

## 未运行

- 本机全量 `pnpm test`、`web-browser` 及 Ubuntu Linux CI（推主线后由 GitHub Actions CI 自动执行）。
