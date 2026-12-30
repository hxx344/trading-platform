# 资产账本 Bitget 总资产估值同步与原生跨所账户只读复用（`asset:bitget`）

2026-12-31，R3。变基同步主线 `v0.435.0`（`6895d400`）后的提交区间 `6895d400..431afc66`：基线功能提交 `44a53b33`（首审原基线 `660f37d0`）、首轮 R3 修复 `610960b8`（原 `07c7bc4c`）、二轮增量修复 `431afc66`（原 `16558352`）。范围含 `src/service/{credential-reuse,domain-assembly,native-accounts-assembly}.ts`、`src/asset/sources/{bitget-deposit,bitget}.ts`、`src/asset/{types,asset-values,views,source-ledger,seed,source-import,ledger-read,sync,store,http,wallet-deposit-source,bitget-deposit-proof}.ts`、`scripts/asset-demo.ts`、`web/src/shared/read-view-client.ts`、`web/src/settings/{credential-reuse-form.ts,CredentialReusePanel.tsx}`、`web/src/asset/{asset-connection-form.ts,asset-format.ts,asset.css,AssetPage.tsx,AssetConnections.tsx}`、对应前后端及双视口浏览器测试，以及 [asset.md](../asset.md)、[global-risk.md](../global-risk.md)、[frontend.md](../frontend.md)、[module-index.md](../module-index.md)。

## 审查

作者自审后，由隔离的双轨独立只读审查者（后端安全/资金口径 + 前端交互/文档）完成 R3 首轮深审，再由隔离的高深度增量复审者与轻量二轮增量复审者依次核验增量修复闭环、共享契约调用方与失败路径断言。全过程无 P0 缺陷。首轮共检出 4 项 P1、9 项 P2、3 项 P3；一轮修复后复审确认后端全部闭环并进一步收敛前端 2 项半闭环 P1、1 项 P2、1 项 P3；二轮修复与复审确认全部清零（P0 = 0、P1 = 0、P2 = 0、P3 = 0）。

| 级别 | 编号与发现 | 修复与回归断言 |
| --- | --- | --- |
| P1 | `BG-P1-1`（`BE-P1-1`）：存量独立 Bitget 连接（仅有连接记录、无 `mode='bitget'` 行或仅有手动 `Bitget` 行）升级后 `sync` 失败且滞留旧 `scope` | `src/asset/sync.ts` 提取 `syncOwnBitgetSource` 并在 `refresh()` 接入，自动新建或原位升级唯一手动 Bitget 行、刷新 `accountMode`/`scope`/`label`，严守重复行拒覆、密文损坏不降级复用源及 L209 联动拒权。`test/asset-bitget-deposit-proof.test.ts` 覆升级建行/原位合并与全部独立失败路径。 |
| P1 | `BG-P1-2`（`BE-P1-2`）：L207/L209 并发交错：`onCredentialReuseChange` 未中止在途复用同步且 `off->on` 同版本可能回写旧值或旧错；`revocationTime` 未并入同步；原生 Bitget 账户变更未主动触发账本刷新 | `native-accounts-assembly.ts` 与 `domain-assembly.ts` 补齐 `onVenueAccountChange` 订阅；`store.ts` 将 `externalBitgetPerms` 升为有界 LRU + 单调下界 `externalBitgetDeniedFloor`，变更时立即推进下界并中止在途代次；`sync.ts` 在事务外合并 `revocationTime` 并用 `wasCurrent` 阻断抢占旧错回写。`test/asset-bitget-deposit-proof.test.ts` 阻塞实测 `off->on` 竞态与 `at <= resetAt` 拒绝。 |
| P1 | `BG-P1-3`（`FE-P1-1` + `R2-P1-2`）：资产页 Bitget 一键复用后撞上 30 秒同步节流或服务端在途挂载自动同步返回 `409 busy` 被静默丢弃，导致总览长时间无余额 | `store.ts` 与 `sync.ts` 增加一次性 `bypassSyncThrottleOnce`；`src/asset/http.ts` 将 `request.signal` 透传给 `ledger.sync` 并在中止时返回 `disconnect`；`AssetPage.tsx` 为 `restart: true` 增加有界 `409 busy` 重试与定时器清理。`web/browser/credential-reuse.test.mjs` 真实阻塞首轮挂载同步触发 `409 busy` 并验证自动重试即时入账 `$10,011.74`。 |
| P1 | `BG-P1-4`（`FE-P1-2` + `R2-P1-1`）：Step-Up / 2FA 重放窗口内来源账号轮换、模式切换、下线、独立连接抢占或载荷漂移未被 `canReplay` 拦截，且组件卸载未中止在途写请求 | `credential-reuse-form.ts` 新增 `sameQuickReuseTarget` 与 `canReplayCredentialReuseSave`；`AssetConnections.tsx` 与 `CredentialReusePanel.tsx` 补齐卸载 `AbortController`、`signal` 透传及确认后/重放前一致性复核。`web/test/credential-reuse-form.test.mjs` 完整覆盖 8 类漂移失败路径。 |
| P2 | `BE-P2-1`～`BE-P2-4`、`FE-P2-1`～`FE-P2-5`、`R2-P2-1`：复用 `revision` 改用脱敏 UID 哈希防明文落盘；`http.ts` 映射 `PositionsPermissionError -> 400`、`BitgetReadThrottle -> 429`；`sources/bitget.ts` 补齐中止短路、Coinbase 时效、`row.ts` 纯整数、`Promise.allSettled` 优先拒权、负余额与有限单价校验；前端停轮询 404、防手动连接并发、自动清提示及补齐端到端装配与独立连接失败路径测试、修正文档矛盾句 | 均已同批修复并经两轮增量复审与对应单测/浏览器用例核验闭环。 |
| P3 | `BE-P3-1`、`FE-P3-1`、`FE-P3-2`、`R2-P3-1`：清理 `bitget-deposit-proof.ts` 死代码与 `read-view-client.ts` 无效前缀删键、保存后刷新总览展示缓存、去掉硬编码 `UID` 前缀并放宽外部删源后的提示清除条件 | 均已同批清理并核验闭环。 |

## 验证与回滚

- Windows 原生在变基后最新代码提交 `431afc66` 执行：`pnpm check`（0 TS 错误、15/15 架构守卫、3/3 契约守卫）、`pnpm run lint:ts`（1558 生产 + 753 测试，0 违规）、`pnpm build:web`（1.18s）、`test/asset-bitget-deposit-proof.test.ts`（13/13）、`test/asset-http.test.ts`（4/4，1 项 Linux 专属跳过）、`test/credential-reuse.test.ts`（6/6）、`web/test/credential-reuse-form.test.mjs`（4/4）、`web/test/asset-connection-form.test.mjs`（1/1）、`web/browser/credential-reuse.test.mjs`（1280×800 与 390×844 双视口 + 在途 409 重试共 3/3）及 `web/browser/asset.test.mjs`（21/21）；并在首轮修复提交上执行 `pnpm quality:test`（16 个受影响测试集全通）。
- 未连接真实 Bitget 公网 API（按安全边界使用替身与隔离数据验收）；Windows 本机跳过的 Linux 专属目录 `fsync`、服务进程锁与完整 systemd 安装验收交由候选预验（`pnpm quality:preflight --dispatch`）与正式主线 CI 核实；未部署服务器。
- 可回滚至已发布的 [v0.435.0](https://github.com/hxx344/trading-platform/releases/tag/v0.435.0)（`6895d400`）。零 SQLite DDL 变更；`credential-reuse.json` 在 `asset:bitget` 为 `off` 时不写入该键，关闭后回滚零报错（未关闭直接回滚时旧版按安全降级暂停复用，在设置页点击「按当前配置恢复保存」即可恢复）。

~~~quality
{
  "reviewed": "431afc66f25706745782787269fcd4b989f09253",
  "findings": [
    {
      "id": "BG-P1-1",
      "severity": "P1",
      "cause": "legacy-bitget-connection-upgrade-sync",
      "file": "test/asset-bitget-deposit-proof.test.ts",
      "title": "Bitget 存量库升级兼容：已有独立连接但无 mode=bitget 行或仅有手动 Bitget 行时，sync 自动建行/原位升级并刷新口径"
    },
    {
      "id": "BG-P1-2",
      "severity": "P1",
      "cause": "bitget-reuse-l207-l209-inflight-race",
      "file": "test/asset-bitget-deposit-proof.test.ts",
      "title": "Bitget L207/L209 并发交错：onCredentialReuseChange 立即中止在途复用同步且拒绝 off->on 回写与重置前旧缓存"
    },
    {
      "id": "BG-P1-3",
      "severity": "P1",
      "cause": "bitget-quick-reuse-sync-throttle-and-409-busy",
      "file": "web/browser/credential-reuse.test.mjs",
      "title": "Bitget 一键复用撞上在途挂载自动同步：遇到 409 busy 自动重试并即时入账"
    },
    {
      "id": "BG-P1-4",
      "severity": "P1",
      "cause": "credential-reuse-stepup-replay-target-drift",
      "file": "web/test/credential-reuse-form.test.mjs",
      "title": "canReplayCredentialReuseSave：Step-Up 重放窗口内拦截账号轮换、模式切换、下线、独立连接抢占与载荷漂移"
    }
  ]
}
~~~
