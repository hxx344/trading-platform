# 2026-12-08 代码精简与公共设施抽离审查记录

- **范围**：基于 `origin/main`（`9713decf`，`v0.212.0`）的公共设施抽离与无损重构（89 文件，净减约 3,700 行，不改变业务行为、接口契约与数据库结构）：
  - **A 组（测试公共脚手架，R1）**：新增 `test/helpers/{apyx-fixtures,fake-venue,http-server,monitor-perpetual,temp-dir}.ts`，统一 `apyx`、交易所模拟基类、永续监控及高频临时目录/HTTP 登录测试样板。
  - **B 组（前端公共组件与表单，R2/R3）**：新增 `web/src/{dual-leg-form-shared,apyx-browser-utils,apyx-form-shared,apyx-vault-shared,varlighter/form-shared}`，收敛双腿交易三页（`Oil`/`Hynix`/`GoldOil`）及监控壳、`NativeVenueAccount`/`NativeHyperliquidAccount`、`web/src/varlighter/` 表单与 SVG 模板、以及 `Apyx` 冷钱包面板与表单。
  - **后端公共设施（R2/R3）**：
    - `src/eth/{builder-client,mev-share,endpoints}.ts` 统一 Flashbots EIP-191 JSON-RPC 传输与 MEV-Share SSE 框架，`src/apyx/{flash-loop-builder,mev-share}.ts` 瘦身为薄业务适配层；
    - 新增 `src/live/venue-account-store.ts`，统一 `bitget`/`hyperliquid`/`aster` 三所下单账户 0600 原子存储与 L201/L207/L209 权限撤销边界；
    - 新增 `src/varlighter/{query-worker,ref-tick-feed}.ts`，统一 Worker 超时/Epoch 缓存管理（L089）与 `arcus`/`binance` 参考源录制调度。
- **风险等级**：**R3**（涉及 `src/eth/` 与 `src/apyx/` 私有交易提交、`src/live/` 凭据存储、Apyx 冷钱包前端表单）。
- **回滚版本**：`v0.212.0`（`sudo bash install.sh --version v0.212.0`，不改数据库结构、配置格式与安装脚本，回退无需迁移数据）。

## 审查结论

首轮两路独立审查（高深度档 R3 后端 + 轻量档前端/测试）与二轮增量独立复审已完成：**最终 P0 = 0、P1 = 0、P2 = 0、P3 = 0，通过合并门槛**。

| 轮次 | 级别 | 问题 | 处置 |
| --- | --- | --- | --- |
| 1（后端 R3） | P0 | `src/eth/builder-client.ts` `!res.ok` 未按 `signal`+16KB 字节流读取纯文本/字符串 `error` 正文，且 `UNCERTAIN_MEV_SHARE_ERR_RE`/`UNCERTAIN_RPC_ERROR_RE` 缺少 `already known`/`nonce too low`/`already submitted`/`duplicate`/`busy`/`temporary`/`overload`/`rate-limit` 保守分类 | 已修：`readErrorBodyTextLimited` 读原始错误体（4xx 流中断按传输异常保守判 `unknown`），补齐两处不确定正则并在 `test/mev-backrun.test.ts` 补失败路径单测 |
| 1（双路） | P0/P1 | 首轮基线 `7341d812` 基于开工时的 `532d2c52`，落后推进后的 `origin/main`（`377e849f`、`92e42817`、`9713decf`） | 已修：变基对齐 `origin/main`（`9713decf`），完整保留 `377e849f` Apyx 全栈安全修复、`92e42817` `replayWorker.terminate()` 与 `v0.212.0` 移除 Ondo |
| 2（增量复审） | P2 | `test/mev-backrun.test.ts` 尚未覆盖 4xx 响应流中途报错与超 16KB 截断两条边缘用例 | 已修：同批在 `test/mev-backrun.test.ts` 补齐两条边缘失败路径断言并复跑通过 |

## 已运行验证

- `pnpm check`（后端 `tsconfig.json` + 前端 `web/tsconfig.json`）：通过（0 错误）。
- `pnpm build:web`：通过（`ApyxPage` / `ApyxLoopVaultPanel` / `ApyxFlashLoopTab` 打包体积缩小约 35 kB）。
- `node deploy/component-digests.mjs .`：通过（验证后已清理临时 `.*-sha256` 产物）。
- `test/architecture.test.ts`：12/12 通过（零循环、分层方向及 8 个 DEX Worker 静态入口守卫全绿）。
- 后端与前端定向回归：`test/mev-backrun.test.ts`、`test/read-token.test.ts`、`test/apyx-exec.test.ts`（99/99）、`test/apyx-flash-loop-engine.test.ts`（53/53）、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-page.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/apyx-alerts.test.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx-l205-hedger.test.ts`、`test/apyx.test.ts`、`test/live-{bitget,hyperliquid,aster}.test.ts`、`test/varlighter*.test.ts`、`test/dex-{arcus,binance}-ticks.test.ts`、`test/dex-service.test.ts`、`web/test/varlighter*.test.mjs`、`web/test/native-*.test.mjs`、`test/{oil-form,hynix,goldoil,four-leg}.test.ts` 全部通过。
- 离线浏览器验收：`web/browser/{hynix,dex-accounts,monitor,loading,m50,resource}.test.mjs` 与 `test/browser/native-spread-navigation.js` 20/20 通过；`scripts/dev-apyx.ts` 登录后 `#/apyx`、`/trade`、`/flash-loop`、`/wallet` 1280×800 与 390×844 双视口零报错、零 CSP 违规、0px 横向溢出。

## 未运行（交由 Linux CI 验证）

- Windows 本机条件跳过的 POSIX `0o600` 权限 / 符号链接 / `SIGTERM` 停服用例（`test/live-{bitget,hyperliquid,aster}.test.ts` 8 项、`test/dex-service.test.ts` 4 项、`test/web.test.ts` 符号链接 1 项），以 Ubuntu 主线 CI 结果为准。
