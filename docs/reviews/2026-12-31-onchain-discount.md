# Top 100 链上折价与「砸盘 vs 超发」归因监控（`onchainDiscount`）

2026-12-31，R2。首审 `6998803e..eb6852e2`，增量复审 `eb6852e2..8770c4fd`，测试声明顶层化 `bd967489`，预验修复 `test/service.test.ts` 顺序与停服清理 `f0581fd8`。范围含 `src/onchain-discount/`、`src/service/onchain-discount.ts`、`web/src/onchain-discount/`、共享装配与只读投影/写路由策略、`test/onchain-discount-*.test.ts`、`web/test/onchain-discount-form.test.mjs`、`web/browser/onchain-discount.test.mjs` 以及 [onchain-discount.md](../onchain-discount.md)、[frontend.md](../frontend.md)、[module-index.md](../module-index.md)。

## 审查

作者自审后，由隔离的独立只读审查者完成首轮 R2 审查，并由新的独立只读复审者核验增量修复闭环与直接调用方回归。无 P0 缺陷。首轮定位 9 项 P1、7 项 P2 与 1 项 P3；除 P2-6 因版本尚未发布受回滚规则门禁限制而延后登记外，其余全部同批修复并经增量复审确认闭环（P0 = 0、P1 = 0、已登记未修 P2 = 1、P3 = 0）。

| 级别 | 编号与发现 | 修复与回归断言 |
| --- | --- | --- |
| P1 | `OD-P1-1`：自动发现 EVM 标的硬编码 18 位精度，导致非 18 位代币的供给和 Mint 金额缩放失真 | `clients.ts` 对非精选 EVM 标的经 Multicall3 实测 `decimals()`（`auto_top100` 不可读 fail-closed），`store.ts`/`feed.ts` 持久化回写并透传给取证。`test/onchain-discount-clients.test.ts` 与 `test/onchain-discount-feed.test.ts` 覆盖 6 位精度与不可读拒绝。 |
| P1 | `OD-P1-2`：供给与 LST 汇率基线查询仅有 `ts <= ?` 上界，停机数日后易误把陈旧快照当作 15m/1h/24h 急性跳变 | `store.ts` 为 15m/1h/24h 基线增加最旧下界（`[15m,30m]`、`[1h,2h]`、`[24h,30h]`），超界返回 `null` 走冷启动 fail-closed。`test/onchain-discount-store.test.ts` 覆盖 72h 陈旧历史排除。 |
| P1 | `OD-P1-3`：EVM 主 RPC 返回过期区块头时仍透传汇率/暂停态/块号 | `clients.ts` 遇过期块头自动切备用 RPC，全过期清空字段并标异常；`attribution.ts` 与 `feed.ts` 统一以 `supply.fresh` 门控公允价、落盘与取证。`clients`/`attribution`/`feed` 单测均覆过期场景。 |
| P1 | `OD-P1-4`：CoinGecko 兜底覆写当前时钟且告警引擎将其视作可靠现货证据，CEX 断源时可误发恢复 | `clients.ts`/`feed.ts` 保留真实 `coingeckoUpdatedAt` 且超 30m TTL 拒用；`alerts.ts` 将 `coingecko_fallback` 排除出可靠价格证据（L228）。`clients`/`alerts` 测试核验不误恢复。 |
| P1 | `OD-P1-5`：`alerts.ts` 在 `stale_ignored` 后仍改写 `lastVerdict` 并可能触发越界升级红卡 | `alerts.ts` 在 `evalRes.action === 'stale_ignored'` 时早退返回。`test/onchain-discount-alerts.test.ts` 核验过期 `overmint` 快照不越界发升级卡。 |
| P1 | `OD-P1-6`：前端告警保存仅写局部 override 未作废在途旧 GET，且无保存期草稿保护（L089） | `OnchainDiscountPage.tsx` 改用 `stateRes.commit`/`alertsRes.commit`，`OnchainDiscountAlertsPanel.tsx` 加 `editSeqRef` 保护保存期新编辑。`web/browser/onchain-discount.test.mjs` 拦截慢旧 GET 实测不回覆。 |
| P1 | `OD-P1-7`：`feed.ts` 在途轮询期间删改/停用标的会孤儿回写，删标残留 `activeCount` 与旧缓存 | `feed.ts` 引入 `targetVersions` 代次与 `isTargetStillValid` 落盘/告警前复核、`inFlightCount` 并发计数、清理未命中旧缓存；`alerts.ts` 新增 `removeTarget`。`test/onchain-discount-feed.test.ts` 完整覆盖。 |
| P1 | `OD-P1-8`：Mint 日志正向分片在限流截断时漏扫最新块，二跳查询未分片且未排除向 `0x0` 销毁 | `clients.ts` 改为自 `toBlock` 倒序分片，二跳自首次 Mint 块倒序分片并排除 `ZERO_TOPIC_ADDRESS` 销毁。`test/onchain-discount-clients.test.ts` 覆限流截断与 70% 净卖出占比。 |
| P1 | `OD-P1-9`：自定义标的允许提交无 `rateSpec` 的 `lst_exchange_rate`，入库后永久卡死在 `inconclusive` | `contracts.ts` 新增 `CUSTOM_TARGET_CATEGORIES`，`store.ts` 与前端表单同步拒绝自定义无规格 `lst_exchange_rate`。`store`/`http`/`form` 测试全覆。 |
| P2 | `P2-1`～`P2-5`、`P2-7` 与 `P3-1`：缺现货 vs 缺汇率文案区分、多链健康与 DexScreener 400/500 折半、自定义地址更新与内置 `fixedCap` 保留、升级刷新冷却与测试历史刷新、写路由严格类型/脱敏、失败路径测试补齐与无用导入清理 | 均已同批修复并由对应单测及浏览器用例核验闭环。 |
| P2（登记保留） | `P2-6`：`src/service/rollback-rules.ts` 尚未为 `disabledModules` 新增 `onchainDiscount` 阻断规则 | `test/rollback-preview.test.ts:243,258` 强制要求规则边界须为已发布标签（`ROLLBACK_KNOWN_RELEASES`），当前版本发版前不可写入。已于 [onchain-discount.md](../onchain-discount.md) 写明回退前移除 `onchainDiscount` 的步骤，且未审区间默认给 `unknown` 提示；待本版本正式发布并同步 `ROLLBACK_KNOWN_RELEASES` 时一并登记。 |

## 验证与回滚

- Windows 原生执行 `pnpm check`（0 TS 错误，15/15 架构守卫、3/3 契约守卫）、`pnpm lint:ts`（1554 prod + 752 test，0 违规）、`pnpm build:web`（1.46s）、18 个单测与契约测试文件（含 7 个本模块单测共 31 项失败/成功路径断言）及 3 个真实无头 Chrome 浏览器验收套件（1280×800 与 390×844，共 11/11 通过，含 L089 慢 GET 竞态、筛选持久化与哈希深链）。
- 未连真实公网 RPC/交易所与飞书通道，未运行 Windows 不支持的 `test/service.test.ts` 目录 `fsync` 与完整 Linux 安装验收，交由候选预验（`pnpm quality:preflight --dispatch`）和主线 CI 覆盖；未部署服务器。
- 可回滚至已发布的 [v0.430.8](https://github.com/hxx344/trading-platform/releases/tag/v0.430.8)。独立库 `onchain-discount.sqlite` 无需迁移会被旧版静默忽略；若曾在模块开关停用过 `onchainDiscount`，回退前须重新开启或从 `config.json` 的 `disabledModules` 移除该键。

~~~quality
{
  "reviewed": "f0581fd834650d1346051bc4c3c6f0b48bb230cd",
  "findings": [
    {
      "id": "OD-P1-1",
      "severity": "P1",
      "cause": "evm-auto-target-hardcoded-decimals",
      "file": "test/onchain-discount-clients.test.ts",
      "title": "P1-1: 自动发现 EVM 标的经 Multicall3 读取真实 decimals，6 位精度不被按 18 位缩错且 decimals() 不可读时 fail-closed"
    },
    {
      "id": "OD-P1-2",
      "severity": "P1",
      "cause": "unbounded-supply-baseline-lookback",
      "file": "test/onchain-discount-store.test.ts",
      "title": "P1-2: 供给与 LST 汇率基线受最旧时间窗口约束，停机数日后不误用陈旧历史算作 15m/1h/24h 急性跳变"
    },
    {
      "id": "OD-P1-3",
      "severity": "P1",
      "cause": "stale-evm-head-passthrough",
      "file": "test/onchain-discount-clients.test.ts",
      "title": "P1-3: EVM 主 RPC 返回过期区块头时自动切换备用节点，全部过期时清空汇率/暂停态/块号并标记异常"
    },
    {
      "id": "OD-P1-4",
      "severity": "P1",
      "cause": "coingecko-fallback-clock-and-recovery",
      "file": "test/onchain-discount-alerts.test.ts",
      "title": "P1-4 / P1-5 / P2-4: coingecko_fallback 不触发误恢复，stale_ignored 快照绝不越界升级，升级后刷新冷却防紧邻重复提醒"
    },
    {
      "id": "OD-P1-5",
      "severity": "P1",
      "cause": "stale-ignored-alert-upgrade-bypass",
      "file": "test/onchain-discount-alerts.test.ts",
      "title": "P1-4 / P1-5 / P2-4: coingecko_fallback 不触发误恢复，stale_ignored 快照绝不越界升级，升级后刷新冷却防紧邻重复提醒"
    },
    {
      "id": "OD-P1-6",
      "severity": "P1",
      "cause": "frontend-stale-get-overwrites-save",
      "file": "web/browser/onchain-discount.test.mjs",
      "title": "P1-6: 飞书告警保存通过 commit 作废延迟旧 GET 竞态、保留保存期新草稿并支持测试卡片即时刷新历史、筛选持久化与哈希深链"
    },
    {
      "id": "OD-P1-7",
      "severity": "P1",
      "cause": "feed-inflight-target-mutation-race",
      "file": "test/onchain-discount-feed.test.ts",
      "title": "P1-7: 在途轮询期间删除或停用标的阻断孤儿回写与误告警，清理告警活跃计数与未命中旧缓存并正确统计并发 polling"
    },
    {
      "id": "OD-P1-8",
      "severity": "P1",
      "cause": "mint-forensics-forward-truncation-and-unbounded-hop",
      "file": "test/onchain-discount-clients.test.ts",
      "title": "P1-8: EVM Mint 取证从最新区块倒序分片并在截断时优先覆盖近期增发，二跳转出按分片查询且排除 0x0 销毁"
    },
    {
      "id": "OD-P1-9",
      "severity": "P1",
      "cause": "custom-lst-missing-rate-spec",
      "file": "test/onchain-discount-store.test.ts",
      "title": "P1-9 / P2-3: 自定义标的拒绝无 rateSpec 的 lst_exchange_rate，支持更新链地址且内置标的保留 fixedCap"
    }
  ]
}
~~~
