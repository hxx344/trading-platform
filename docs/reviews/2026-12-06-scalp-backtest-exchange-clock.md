# R2 独立代码审查记录：剥头皮回测按交易所时间取撮合价

- **日期**：2026-12-06
- **版本与回滚基线**：`v0.190.0`（回滚版本 `v0.189.0`，直接回退，没有数据迁移）
- **风险等级**：R2（只改回测取价、读库与页面面板；不下单，不改实盘、录制与库结构）
- **改动范围**：`src/varlighter/scalp.ts`、`scalp-worker.ts`、`web/src/varlighter/varlighter-form.ts`、`VarLighterDetail.tsx`、`scripts/dev-varlighter.ts`、`test/dex-scalp.test.ts`、`web/test/varlighter-form.test.mjs`、`docs/dexspread.md` 第 64 节、`docs/live-results.md`

## 一、独立审查结论（只读子代理，范围 `aa7caa35..9d61efe6`）

- **结论**：`P0 = 0`、`P1 = 0`、`P2 = 3`、`P3 = 5`，全部在同批修复；修复由作者经本机单测与分支 CI 自验，未再开第二轮独立审查。审查者运行了 `test/dex-scalp.test.ts` 与 `web/test/varlighter-form.test.mjs`，没有运行类型检查、构建与浏览器验证。

### 已核实的正确项

1. 二分查找只依赖时间轴单调，运行最大值保证单调；断点行按「本机时刻 − 中位数」落位后钳在前一行之后，「断点之前那段不知道」语义不变。
2. 信号的四次取价都走本机时间轴，限价取自本机看到的盘口，没有前视；撮合读到本机更晚才收到的行是模型本意。`busyUntil`、持仓计时、终点前 `latencyMs` 的截断与期末平仓都仍在本机时间轴上，互不矛盾。
3. 工作线程：`PRAGMA table_info` 与 `query_only`、同一读事务兼容；`src` 为空或非数按没有处理；`local` 口径不读 `src`，开销不变。
4. 兼容：`fillClock` 可选，直接调 `runScalp` 缺省走 `local`；`scalp-live.ts` 与实盘配置解析不引用回测参数；只读 MCP 的回测不含剥头皮回测；页面在 `result.clock` 缺失时不显示说明、不报错，填入预设保留 `fillClock`。
5. LESSONS L063、L214、L100、L208 未触碰。

### 问题清单与处置

| 级别 | 位置 | 摘要 | 处置 |
| --- | --- | --- | --- |
| P2 | `scalp.ts` `exchangeAxis` | 带 `src` 的行只有个位数时仍建时间轴，个别行几秒的滞后会让整段取价静默偏移 | 已修复：不到 30 行（`SCALP_SRC_ROWS_MIN`）不建轴，退回本机口径并回报行数 |
| P2 | `scalp.ts` `exchangeAxis` | 超前的 `src` 会让不回退的时间轴把后面的行都钉住，撮合取到过期一档（实测没有超前的行，防御性） | 已修复：`src` 超前本机时刻 1 秒以上（`SCALP_SRC_AHEAD_MS`）当作没有 |
| P2 | `test/dex-scalp.test.ts` | 换轴后的断点、过旧规则没有直接断言；交易所口径下的反手、到时平仓没有覆盖 | 已修复：补了这几组用例 |
| P3 | `scalp.ts` 注释、第 64.3 节 | 多占内存的字节数说法不一致 | 已修复：统一为建轴期间最多 24 字节、建好后 8 字节 |
| P3 | 第 64.6 节 | 引用的审查记录文件还不存在 | 已修复：即本文件 |
| P3 | `scalp-worker.ts` | Entropy 腿读库上界按本机时刻留的余量没写假设 | 已修复：加注释 |
| P3 | 第 64.4 节 | 新页面对旧 DEX 服务会被明确拒绝，文档没提 | 已修复：补一句 |
| P3 | `varlighter-form.ts` | 下单延迟的提示没区分两种口径 | 已修复：提示补「按交易所时间取价时不含应答回程」 |

## 二、验证汇总

### 已运行

- `pnpm check`、`pnpm build:web`（Windows 本机）通过；`node --test test/dex-scalp.test.ts`（14 通过）、`node --test web/test/varlighter-form.test.mjs`（28 通过）。
- 分支 CI 第一轮（run 47560636896，提交 `9d61efe6`）全部通过，修复后的第二轮（run 47561161416，提交 `06035a67`）全部通过；其后主线进了 v0.189.0（Aster 接针，文件不重叠），变基后的分支 CI 结果见发布提交说明。
- 替身预览页面（`scripts/dev-varlighter.ts`）两种口径各回测一次，说明文字与口径一致，窄屏无横向溢出，无 CSP 报错。
- 服务器录制对照：NVDA 升级后 21 分钟，见第 64.6 节。

### 未运行

- 真实服务器上的页面回测；用实盘订单校准交易所口径下的 `latencyMs`（升级后还没有实盘单）。已登记在 `docs/live-results.md`。
