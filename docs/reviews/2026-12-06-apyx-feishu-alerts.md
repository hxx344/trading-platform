# Apyx 飞书行情与砸盘监控（v0.188.0）代码审查记录

- **日期**：2026-12-06
- **目标版本 / 回滚版本**：`v0.188.0` / **`v0.187.0`**（`sudo bash install.sh --version v0.187.0`；`apyx.sqlite` 仅新增三张告警表，旧版本忽略它们，零迁移）
- **风险等级**：**R2（中风险）** — 新增只读链上 `eth_getLogs` 扫描、飞书监控规则评估引擎、`apyx.sqlite` 只加不改三表、仅限登录会话的 `/api/apyx/alerts*` 路由与前端配置面板；不触碰 CoW 实盘执行逻辑、`apyx-exec.sqlite`、热钱包、`config.json`、`secrets.json`、只读令牌白名单或 `install.sh` / systemd 单元。
- **审查方式**：三轮独立只读子代理审查（每轮隔离上下文新开审查员：首轮全量 D1–D7 审查 + 第 2 轮增量复核 + 第 3 轮最终确认）
- **变更范围**：
  - 新增：`src/apyx/alerts.ts`、`web/src/apyx-alerts-form.ts`、`web/src/ApyxAlertsPanel.tsx`、`test/apyx-alerts.test.ts`
  - 修改：`src/apyx/contracts.ts`、`src/apyx/abi.ts`、`src/apyx/rpc.ts`、`src/apyx/model.ts`、`src/apyx/feed.ts`、`src/apyx/http.ts`、`src/apyx/store.ts`、`src/service/apyx.ts`、`src/service/main.ts`、`web/src/ApyxPage.tsx`、`web/src/styles.css`、`scripts/dev-apyx.ts`、`test/apyx-abi.test.ts`、`docs/apyx.md`、`docs/frontend.md`、`docs/feishu-alerts.md`

## 一、已核实内容

1. **D1 语义与精度**：Curve `TokenExchange` `topic0` 与 `ethers.id` 逐字节核对一致；纯 `BigInt` 解码与 `scaleBigInt` 缩放（L208）；`sold_id=0 → bought_id=1` 与 `coinsVerified` 校验；同 `txHash` 拆单合并；12 秒/块估算 5 分钟滑窗；折溢价符号与实时理论 CR、官方 CR、封顶 1.00 防锁死重武装、金库折价、Curve USDC 占比、Morpho 核心池利用率口径核对无误。
2. **D2 状态、缓存与时效**：新鲜度门控防止过期 STRC / Morpho / RPC 误报；L049 扣耗时轮询且开启监控维持 30 秒活跃周期；L089 前端 `baseRevision` 乐观锁与 `alerts.commit(updated)`；`GET /api/apyx` 携带 `alertsSummary` 正常命中 `ReadViewCache` 204 及变更失效，`/api/apyx/alerts*` 不进读缓存。
3. **D3 失败路径与有界恢复**：`eth_getLogs` 按 40 块分片、单轮最多 3 片（120 块），独立冷却表 `logCooldownUntil` 与主 `eth_call` 隔离；正常增量保留 2 块回看重叠且严守 `minScanBlock` 不倒灌历史；在途扫描通过 `swapScanEpoch` 淘汰陈旧结果/错误；`apyx.sqlite` 损坏平滑降级且保存答 503；`monitorOutbox` 扩大覆盖 `apyx` / `optionsIv` 并在生命周期完整 `flush` / `close`。
4. **D4 安全与鉴权**：`/api/apyx/alerts*` 须登录会话（401）、写操作须 `x-pa-executor: 1`（403）、只读令牌双重拦截（403）；复用既有 `feishuMonitor` / `feishu` 机器人，无新增自定义 Webhook（无 SSRF 面）；告警消息限 1,400 字且不含自定义 RPC URL / 密钥 / 本地路径；页面零内联 `style=` 满足 CSP。

## 二、问题与处理

| 轮次 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- |
| 第 1 轮 | **P1** | `src/apyx/rpc.ts` / `src/apyx/alerts.ts` | 跨节点滞后 1–2 块或链顶 1 块重组无回看重叠可能漏扫链顶砸盘 → 已修复：新增 `CURVE_LOG_OVERLAP_BLOCKS = 2` 与 `minScanBlock`，配合持久 `reportedTxSet` / `windowTxSet` 按 `txHash` 去重并补回归测试 |
| 第 1 轮 | **P2** | `src/apyx/alerts.ts` / `src/apyx/feed.ts` | 在途 `fetchCurveApxUsdcSwaps` 期间关闭或重置砸盘扫描未淘汰迟到结果/错误（L089） → 已修复：引入递增 `swapScanEpoch`，校验不匹配直接丢弃 |
| 第 1 轮 | **P2** | `src/apyx/alerts.ts` | 关闭 `enabled` 或 `sourceStaleEnabled` 时未静默重武装已触发规则，重开可能补发陈旧恢复通知 → 已修复：`save()` 新增 `rearmAllStateRules` 与 `source_stale` 静默重武装（保留冷却时间戳） |
| 第 1 轮 | **P2** | `src/apyx/store.ts` | SQLite 运行期故障降级后 `memAlertHistorySeq` 从 1 起算与已有 ID 碰撞 React key → 已修复：SQLite 读写均推进 `memAlertHistorySeq` |
| 第 1 轮 | **P2** | `test/apyx-alerts.test.ts` | 缺少多分片中途失败、轻度/大幅重组、`coinsVerified=false`、`GET /api/apyx` 204 失效与 `monitorOutbox` 接线测试 → 已修复：全部补齐 |
| 第 1 轮 | **P3**（5 条） | `feed.ts` / `ApyxAlertsPanel.tsx` / `rpc.ts` / `alerts.ts` / `http.ts` | 测试消息用 `now()` 校验过期、`activeCount` 优先读 `data.config`、严格校验 `rec.address` 与极低均价 `>= 0`、折价转溢价恢复文案与文件头注释 → 已全部修复 |
| 第 2 轮 | **P1** | `src/apyx/alerts.ts:661-673` | 轻度滞后回退 `lastBlock` 未设 `minScanBlock - 1` 下限且 `Math.min` 向下截断可穿透基线 → 已修复：回退钳制 `minRetreat = minScanBlock - 1` 并先拦截 `currentBlock < floor`，移除反向 `Math.min`，补回归断言 |
| 第 2 轮 | **P3**（3 条） | `src/apyx/alerts.ts` / `test/apyx-alerts.test.ts` | `save()` 重置 `swapScanTruncated = false`、首轮无读数过期测试文案、通过 `openApyx` 真实入队 `notify-monitor.sqlite` → 已全部修复 |
| 第 3 轮 | — | 增量复核 | **P0: 0，P1: 0，P2: 0，P3: 0**，全部关闭，满足合并门槛 |

## 三、验证证据

- **已运行**：
  - `pnpm check`（TypeScript 服务端 + `web/` 全量检查通过）
  - `pnpm build:web`（Vite 生产构建通过，894ms）
  - `node --test --test-reporter=dot test/apyx-abi.test.ts test/apyx-alerts.test.ts test/apyx.test.ts test/apyx-page.test.ts test/apyx-exec.test.ts test/feishu-alerts.test.ts test/read-view.test.ts test/options-iv.test.ts test/architecture.test.ts`（全部通过；含 `test/apyx-alerts.test.ts` 9/9）
  - 离线替身浏览器验收（`node scripts/dev-apyx.ts --port 4749`，`1280×800` 与 `390×844` 双视口）：核验页头胶囊、折叠面板 3 开关 + 12 参数 + 预置历史、非法输入拦截、撤销、启用保存、砸盘扫描状态、实时规则入队、测试飞书发送；双视口零整页横向溢出、零内联 `[style]`、零 console / pageerror / CSP 报错
- **未运行**：
  - 真实飞书机器人线上消息推送（按 `docs/live-results.md` 口径，不向生产群发测试消息）
  - Linux 平台专属测试（`test/service.test.ts` 目录 `fsyncSync`、`test/monitor-import.test.ts` 符号链接，本机为 Windows，交由推送后的 Ubuntu CI 验证）
