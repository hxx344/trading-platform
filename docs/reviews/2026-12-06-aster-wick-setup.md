# R3 审查记录：`aster-wick` 页面凭据录入与动态激活（方案 B）

- **日期**：2026-12-06
- **目标版本**：`v0.186.0`（回滚基线 `v0.185.1`）
- **风险等级**：**R3（高风险）** — 涉及 Aster/Binance 私钥与 API 密钥经网页→控制面→执行面安全落盘、跨模块双向钱包隔离、动态用户流与主机账户锁、L207 磁盘凭据吊销语义及跨账户未结清库防线。
- **涉及范围**：
  - 新增：`src/aster-wick/setup.ts`、`src/service/aster-wick.ts`、`web/src/AsterWickSetup.tsx`、`test/aster-wick-setup.test.ts`
  - 修改：`src/aster-wick/{engine,http,module}.ts`、`src/service/{main,module-config,config,mev,feishu-alerts}.ts`、`web/src/{AsterWickPage.tsx,aster-wick-form.ts,module-switch-form.ts,ModuleSwitches.tsx,workspace-nav.ts,styles.css}`、`scripts/dev-aster-wick.ts`、`test/{aster-wick,module-switch,service,read-token}.test.ts`、`docs/{aster-wick,frontend,module-switch}.md`、`README.md`
  - 明确未改：`deploy/install.sh`、全部 systemd 单元、`src/control/main.ts`、`executor-live.sqlite` 结构。

---

## 审查轮次与收口明细

| 轮次 | 独立审查子代理 | 发现统计 | 核心关闭项 |
| --- | --- | --- | --- |
| Round 1 | `b565ed99-4056-4c5f-b61c-9c3b90106024` | 1 P0 / 2 P1 / 6 P2 | **P0-1** 跨账户未结清库改为严格 Fail-Closed 白名单 + `writeLastAccount` 原子落盘；**P1-1** 磁盘凭据文件指纹（`ino`/`size`/`mtimeMs`/`ctimeMs` + 600 + 属主 + 非符号链接）接入启动/运行/视图/防回滚复活；**P1-2** `pendingAddresses` 同步占坑 + 锁后复核封闭 MEV 并发 TOCTOU；**P2-1~6** 初始化期 L205/油开关拦截、`reset()` `shut` 守卫与正常停服中止初始化免误报、`disabledModules` 迁移提示、前端确认后复核与免 503 遥测、POSIX 有界 `readSync`、补全 5 项失败路径单测。 |
| Round 2 | `c9aeab3e-b6a3-424a-801e-8de98f7f3255` | 0 P0 / 1 P1 / 2 P2 | **P1-1-R2** L207 核验上提到 `stepOnce` 顶部覆盖 `running`/`shadow`/`paused`/`pausing`，并在 `assertStartStillValid` 与 `forceUnwindPosition` 补齐核验；**P2-1-R2** 移除高频 WS `onTick` 上的每帧 `lstatSync`；**P2-2-R2** `reset()` 包裹 `removeCredentials` 异常转脱敏 `500 storage` 并同步 `stage='error'`。 |
| Round 3 | `a3515de9-6342-4338-a091-c72417d32ac2` | 0 P0 / 1 P1 / 0 P2 | **P1-1-R3** 将 `this.status !== 'halted'` 移入 L207 告警内层判断，确保凭据吊销进入 `halted` 后 Tick 2+ 每拍均 `return`，不再穿透触发签名余额/对账/撤单调用，并补 Tick 2+ 零签名调用断言。 |
| Round 4 | `6f5cbd6f-67c3-4007-b538-6b8ee1f30913` | **0 P0 / 0 P1 / 0 P2** | **PASS（签核通过）** — 全部阻断项与 P2 项均已闭环且无回归。 |

---

## 验证记录与限制

- **静态检查与构建**：`pnpm check` 通过；`pnpm build:web` 通过。
- **本地单测**：`test/aster-wick-setup.test.ts`（7 组 R3 故障路径用例）、`test/aster-wick.test.ts`、`test/module-switch.test.ts`、`test/module-routes.test.ts`、`test/workspace-nav.test.ts`、`test/mev-setup.test.ts`、`test/feishu-alerts.test.ts`、`test/executor-modules.test.ts` 全部通过。
- **浏览器验收**：本地替身预览 `node scripts/dev-aster-wick.ts --setup --port 4740` 完成 `1280×900` 与 `390×844` 双视口实测（向导校验不回显私钥、oil/独立切换、热激活、影子运行锁定凭据管理、停止后移除回退向导、零 `[style]`、零横向溢出、零 console/pageerror/CSP 报错）。
- **Linux CI 与实盘边界**：Windows 上跳过的 POSIX 权限位（`0o600`）、符号链接 `O_NOFOLLOW`、`uid` 校验及 Linux 抽象套接字 `holdAccountLocks` 交由分支与主线 Linux CI 验证；生产真实账户首次影子观测与小额实盘验证记录在 [live-results.md](../live-results.md)。
