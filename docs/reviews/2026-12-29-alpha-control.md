# Binance Alpha 45–90 天高控盘自动追踪审查与验收

2026-12-29。风险等级 R2（新增只读公开多源发现/链上四桶穿透扫描、`token-regime.sqlite` 纯增量只加不改两张表、只读令牌短地址投影、默认关闭的飞书候选入池告警及 `#/token-regime` 猎手板块，不触及实盘下单、交易凭据边界、旧库结构迁移与部署脚本）。回滚基线为已签名发布的 [v0.412.2](https://github.com/hxx344/trading-platform/releases/tag/v0.412.2)（`0cef987b`）；新增表 `alpha_control_snapshots` / `alpha_control_meta` 与 `alert_config` 新增键对旧版完全兼容，可直接回退至该版本。

## 范围和证据

- 覆盖区间 `b62feb15..ca3101e8`（2 笔功能与修复提交，共 31 个文件；原审查基线为 `8e16662a..30005ebd` 与 `30005ebd..a1c3ac9b`，复审通过后零冲突变基至 `origin/main` `b62feb15`）：
  - `797a44ff`（原 `30005ebd`）：新增 `src/token-regime/alpha-control-{rules,clients,scanner}.ts`（零 `node:*` 纯函数四桶控盘与 7 红线 / 6 硬门槛规则引擎、L206 `anySignal` + `createKeepAlivePool` + `readJsonResponse` 多源只读客户端、Discovery 15m + DeepScan 2m 有界 ≤80 枚分层调度与 L089 暂停中止）；扩展 `store.ts`（纯增量两表与坏库内存降级）、`alerts.ts`（默认关闭 `alphaControlCandidateEnabled` + 24h 冷却，沿用 `token-regime-progress` 路由、零改 `feishu-alerts.ts`）、`feed.ts` / `http.ts` / `read-token.ts` / `read-projections.ts`（`public` 短地址白名单投影、零共享别名表污染）；新增静态组件 `TokenRegimeAlphaControlPanel.tsx` 与表单/样式/离线替身/单测/浏览器验收及模块文档。
  - `ca3101e8`（原 `a1c3ac9b`）：修复首轮独立审查全部 1 项 P1、4 项 P2 与 3 项 P3，并补齐后端与无头 Chrome 失败路径回归测试。
- 主要涉及文件：`src/token-regime/{alpha-control-rules,alpha-control-clients,alpha-control-scanner,store,alerts,feed,http,types}.ts`、`src/service/token-regime.ts`、`src/{read-view,read-token,read-projections}.ts`、`scripts/dev-token-regime.ts`、`web/src/token-regime/{TokenRegimeAlphaControlPanel,TokenRegimePage,TokenRegimeHeader,TokenRegimeWatchlistPanel,TokenRegimeAlertsPanel}.tsx`、`web/src/token-regime/{token-regime-form.ts,token-regime.css}`、`web/src/use-live-resource.ts`、新增 `test/token-regime-alpha-control.test.ts`、受影响单测与 `web/browser/token-regime.test.mjs`，以及 `docs/{token-regime,frontend,module-index}.md`。

## 独立只读审查

两轮审查均由上下文完全隔离的独立只读子代理（无法访问开发协作板与作者自评）执行；首轮按后端（规则/状态/鉴权/单测）与前端（页面/契约/浏览器测试/文档）两路并行全量审查，二轮由全新独立只读审查员按增量复审规范仅核查修复差异、直接调用方及反事实测试有效性。

| 轮次及范围 | 等级 | 发现和处理 |
| --- | --- | --- |
| 首轮后端 `8e16662a..30005ebd`，修复于 `a1c3ac9b`（变基 `ca3101e8`） | P1 | `deepScanOneToken` 与 `executeDiscovery` 在重启后未满 15m Discovery（`cachedDiscovery === null`）或 Upbit/Bithumb/Bitget 单源失败冷却时，会以空值覆写已有 `krw` 与 Bitget 永续腿，导致韩所警示/高占比币种被静默清除红灯误升 `candidate` 或误触 `T1/H6`。已为 `AlphaDiscoveryBatchResult` 增加 `bitgetOk`/`bithumbOk`/`upbitOk` 显式区分空结果与失败冷却，并在 `cachedDiscovery === null` 或单源失败时分所保留既有 `krw` 与 Bitget 腿，补充重启单币刷新与三源并发冷却回归测试。 |
| 首轮后端 | P2 | ① `analyzeDailyWashoutAndGraveyard` 计算 `low180d` / `runupFrom180dLowX` 未剔除首日 `valid[0]` 低点插针，可能导致正常洗盘新币误触 `T6_100X_GRAVEYARD`；改为与 `cleanMaxPumpX`/`closeMaxPumpX` 统一取 `valid.slice(1).slice(-180)` 并补单测。② `T1_NO_EXIT_OR_DEAD` 的刷量假池判定在无 DexScreener 采集时恒空；保持 `dexTurnoverToLiq24h` 诚实为 DEX 口径，同时当其为空且无主流永续时以 Alpha `alphaVolume24hUsd / alphaLiquidityUsd >= 30` 兜底触发并补单测。 |
| 首轮后端 | P3 | `executeDiscovery` 保留 `prev?.discoveredAt ?? at`，并新增 `selectActiveSnapshots` 统一约束进程内与重启后视图 `items.length <= 80`、`meta.trackedCount <= 80`，补齐超 80 枚轮替回归断言。 |
| 首轮前端 `8e16662a..30005ebd`，修复于 `a1c3ac9b`（变基 `ca3101e8`） | P2 | ① 三份文档中回滚基线滞后为 `v0.411.2`，已统一同步至最新已发布签名的 `v0.412.2` 与对应标题锚点。② `web/browser/token-regime.test.mjs` 补齐 Alpha 面板 503/断网保留快照与展开行、`visibilitychange` `resuming` 静默核对、自定义 `min > max` 报错及 `POST /refresh` 429/200(即时 KPI 同步)/403 只读降级用例。 |
| 首轮前端 | P3 | ① `TokenRegimeAlphaControlPanel` 新增 `onAlphaMutated` 回调并在 `TokenRegimePage` 经 `headerData` 即时同步页头 KPI，消除刷新后最多 30s 滞后；② `onToggleAddForm` 移出 setter 内嵌套 setter 的非纯写法。 |
| 二轮增量 `30005ebd..a1c3ac9b` | 已通过 | 8/8 修复闭环，全部新增回归测试反事实成立（撤回修复断言必败、无假绿），无边界回归、无需升级深审；剩余 P0、P1、P2、P3 均为 0。 |
| `v0.414.0` CI 门禁补修 `3fdf2944..7637cdc2` | 已通过 | `v0.414.0` 主线 CI 检出两项门禁：`test/security-audit.test.ts`（`POST /api/token-regime/alpha-control/refresh` 未登记至 `EXEMPT_WRITE_ROUTES`）与 `test/cap-yt-dump.test.ts`（`token-regime-form.ts` 引入 `alpha-control-rules.ts` 导致 `BUILTIN_CEX_SEEDS` 进入前端产物）。已拆出零地址共享契约 `src/token-regime/alpha-control-types.ts` 并在 `src/security/write-route-policy.ts` 补齐 `readonly_refresh` 豁免；三轮隔离只读复核 P0/P1/P2/P3 均为 0。 |

## 验证及限制

- **Windows 原生检查（未用 WSL）**：
  - `30005ebd`（基线）：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`pnpm build:web`、13 份受影响前后端单测（`test/token-regime-{alpha-control,onchain,sampling,alerts,perps,dex}.test.ts`、`test/token-regime.test.ts`、`test/read-{token,view}.test.ts`、`test/{architecture,any-signal,web-css}.test.ts`、`web/test/token-regime-form.test.mjs`）及无头 Chrome `web/browser/token-regime.test.mjs`（10/10，1280×800 与 390×844）全部通过。
  - `a1c3ac9b`（修复）：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`pnpm build:web`、上述 13 份受影响单测（含新增回归用例）及 `web/browser/token-regime.test.mjs`（11/11，含新增失败路径与刷新同步用例）与 `git diff --check` 全部通过。
  - `ca3101e8`（变基对齐 `b62feb15` 后）：复跑 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 与 `git diff --check` 确认在最新主线上零回归。
  - `7637cdc2`（`v0.414.1` 补修）：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`pnpm build:web`（`TokenRegimePage-*.js` 零追踪地址且体积缩减）、`test/security-audit.test.ts`、`test/cap-yt-dump.test.ts`、`test/token-regime-alpha-control.test.ts`、`web/test/token-regime-form.test.mjs` 与 `git diff --check` 全部通过。
- **未运行与待观察项**：
  - 全量 `pnpm test`、全量浏览器分片与 Linux 平台专项验收交由主线 GitHub Actions CI（`ci.yml`）与签名发布工作流（`release.yml`）执行。
  - 未在本地向真实外网 Binance Alpha / GoPlus / OKX Web3 / Bitget / Upbit / Bithumb / 公共 RPC 发起实盘抓取（全部通过离线替身与失败路径单测覆盖）；服务器升级后建议观察首次 15 分钟发现与 2 分钟分批穿透耗时及各公共源限流冷却频率。
