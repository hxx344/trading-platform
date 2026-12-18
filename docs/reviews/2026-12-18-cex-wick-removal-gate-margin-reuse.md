# 彻底移除 CEX 接针、总览 Gate 双池保证金与跨模块兼容 API 复用

2026-12-18，R3。回滚基线为 **`v0.325.0`**（`1170bfe0`，零 SQLite DDL 迁移、零既有 `config.json` / `secrets.json` 破坏性改动）。回退至 `v0.325.0` 时，新增的 `<dataDir>/credential-reuse.json` 会被旧版本安全忽略，旧服务器遗留的 `cexWick` 配置、`cex-wick*.sqlite` 与托管密钥文件亦完整保留在磁盘。

## 范围与审查

- **提交区间与对齐记录**：
  - 审查期原提交（基于 `v0.321.1`）：首审功能基线 `8c54a050`（CEX 接针移除）+ `d25590c9`（Gate 双池保证金与跨模块 API 复用）；首轮修复 `686ff525`；二轮修复 `53edcf66`。
  - 变基对齐 `origin/main`（`1170bfe0`，`v0.325.0`）后对应提交区间 `1170bfe0..d3ad3e91`：
    - `1c3ae246` `refactor(cex-wick)!: 彻底移除 CEX 接针模块并保留旧配置与历史数据兼容`
    - `4a9d9249` `feat(overview,settings): 新增 Gate 双池保证金展示与跨模块兼容 API 互通复用`
    - `4f4de3de` `fix(overview,settings,asset): 修复 R3 审查检出的 L209/L089/L207 竞态与交互缺陷`
    - `65f19f00` `fix(overview,asset): 加固 Gate 拒权状态机与 Hyperliquid 切换地址去重`
    - `d3ad3e91` `fix(asset,docs): 补齐 overviewSnapshot 复用透传并对齐 v0.326.0 版本与回滚基线`
- **多轮独立只读审查闭环**：
  1. **首轮双路高深度 R3 独立审查**（隔离作者上下文，分后端/安全与前端/交互两路并行审查 `8c54a050` + `d25590c9`）：共检出 **0 P0、9 P1、10 P2、2 P3**。
  2. **第一轮增量独立复审**（新开只读子代理，聚焦 `686ff525` 修复差异与失败路径测试）：确认首轮 18/21 闭环，检出 **0 P0、2 P1、1 P2、0 P3**（`gate-margin-cache.ts` `lastTransient` 在冷启动 403+429 / 连续 401+429 / 拒权后 500 下的 L209/L207 边界；`asset/sync.ts` Hyperliquid 复用切换地址去重失效；退避断言弱校验）。
  3. **第二轮终审增量独立复审**（新开只读子代理，核查 `53edcf66` 与新增失败路径单测）：结论 **0 P0、0 P1、0 P2、0 P3**，放行合入。
  4. **变基合并专项只读复核**（新开只读子代理，核查变基到 `origin/main` 后的冲突与整合文件）：确认 `cockpit-wiring`、`domain-assembly`、`l205-arbiter`、`positions-service`、`ticker-tape-positions`、`OverviewPage` 均完整保留主线 `v0.322.0`–`v0.323.0` 能力且无活跃 `cex-wick` 残留，检出 **1 个关联整合遗漏 P2**（`src/asset/store.ts` `overviewSnapshot()` 遗漏 `credentialFallback` 与 `fallbackKeyOf()` 透传），已在 `d3ad3e91` 修复并补齐单测验证。

## 关键缺陷与闭环汇总

| 阶段 | 级别与要点 | 修复与验证 |
| --- | --- | --- |
| 首轮后端/安全 R3 | 9 P1 / 10 P2 / 2 P3（涵盖 L209 权限拒绝数值残留、L207 磁盘凭据轮换/删除与未生效快照隔离、`auto` 降级单飞并发与退避节流、`/api/credential-reuse` 2FA/Step-Up 与只读令牌 `403`、Hyperliquid 地址边界与零私钥暴露、`asset` 独立连接优先与 `uidHash` 禁透出 HTTP、前端 L089 脏草稿防覆盖、`worstMargin` 过滤 `null` 异常行、无障碍提示与样式收敛） | 在 `4f4de3de` 逐项修复并补齐失败路径单测与无头 Chrome 浏览器验收（`test/credential-reuse.test.ts`、`test/gate-margin-cache.test.ts`、`test/global-risk.test.ts`、`test/asset-sync.test.ts`、`test/asset-positions-service.test.ts`、`web/test/credential-reuse-form.test.mjs`、`web/browser/credential-reuse.test.mjs`、`web/browser/overview.test.mjs`） |
| 一轮复审 | P1-1：`gate-margin-cache.ts` `lastTransient` 未校验 `hasValidSnapshot` 导致冷启动 403+429、重复 401+429 或拒权后 500 误留旧诊断或清零有效拒权态；P1-2：`asset/sync.ts` Hyperliquid 复用切换钱包地址时未用 `savedIdentitiesAtStart` 做地址哈希去重；P2：退避窗口断言过宽 | 在 `65f19f00` 补齐 `hasValidSnapshot` 状态守卫、`savedIdentitiesAtStart` 钱包哈希比对与精确退避断言，覆以 `R2-P1-1` / `R2-P1-2` 专项失败路径单测并通过终轮复审（0 P0/P1/P2/P3） |
| 变基整合复核 | P2：`src/asset/store.ts` `overviewSnapshot()`（来自 `v0.322.1` 主线）未传入 `fallbackKeyOf()` 缓存键与 `credentialFallback`，导致总览快速通道漏报复用连接状态且配置变更时不失效 `overview` 读缓存 | 在 `d3ad3e91` 补齐 `overviewSnapshot()` 透传与缓存键失效，并在 `test/asset-store.test.ts` 新增回归单测；`cockpit-wiring.ts` `credentialReuseUpdate` 同步调用 `invalidateOverview()`，`positions-service.ts` `peekHeld()` 同步支持复用 Hyperliquid 持仓 |

## 验证结果与环境边界

环境：Windows 原生 Node v24.22.1、pnpm 11.25.0（未启用 WSL）。

### 1. Rebase 后本地实跑通过项

- `pnpm build:web`：通过（`1.06s`）
- `node scripts/check.mjs`：通过（含 TypeScript 类型检查与文档链接核对）
- `node scripts/lint-ts.mjs`：通过（生产文件 1178 个、测试文件 516 个，0 违规）
- 核心与关联后端/表单单测（全部通过）：
  - `test/credential-reuse.test.ts`、`test/gate-margin-cache.test.ts`、`test/global-risk.test.ts`、`test/read-token.test.ts`、`test/security-audit.test.ts`、`web/test/credential-reuse-form.test.mjs`
  - `test/asset-store.test.ts`（含 `overviewSnapshot` 复用透传与失效新测）、`test/asset-sync.test.ts`、`test/asset-positions-service.test.ts`、`test/crossex.test.ts`、`test/live-hyperliquid.test.ts`
  - `test/architecture.test.ts`、`test/web-css.test.ts`、`test/workspace-nav.test.ts`、`test/ticker-tape.test.ts`、`test/l205-arbiter.test.ts`、`test/read-view.test.ts`、`test/config-retired-pairs.test.ts`、`test/module-switch.test.ts`、`test/rollback-preview.test.ts`、`test/apyx-flash-loop-page.test.ts`
  - `node --test --test-isolation=none test/executor-modules.test.ts`
- 无头 Chrome 浏览器验收（`1280×800` 与 `390×844` 双视口、严格 CSP、零 `[style]` 违例与横向溢出）：
  - 全量 6 套件（44 项断言）：`web/browser/credential-reuse.test.mjs`、`web/browser/overview.test.mjs`、`web/browser/ticker-tape.test.mjs`、`web/browser/loading.test.mjs`、`web/browser/security-audit.test.mjs`、`web/browser/asset.test.mjs` 全部通过（并在最终变基基线上重跑 `overview.test.mjs` + `credential-reuse.test.mjs` 8/8 通过）

### 2. 未验证项与 Linux CI 把关

- **Windows 跳过的 POSIX 行为**：`0o600` 文件权限位校验、符号链接拒绝及 `fsyncSync` 行为与全量 `pnpm test`、安装脚本/systemd 检查，在 Windows 本地不作为通过依据，交由正式发布 SHA 触发的 GitHub Actions Linux CI（`ci.yml`）与签名发布流水线（`release.yml`）实跑把关。
- **实盘与服务器边界**：未调用真实交易所凭据或 `probes/`，未连接或部署生产服务器；正式发版后由用户自行更新服务器。
