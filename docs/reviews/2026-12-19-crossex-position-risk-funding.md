# CrossEx 当前持仓面板风险温度计与资费明细

2026-12-19，R2。回滚版本为 **`v0.326.1`**（基线 `3729d78e`，纯前端改动，无后端接口、SQLite DDL 或配置迁移，直接回退即可）。

## 范围与审查

- **提交区间与文件**：
  - 实际代码区间：`3729d78e..3dbcd9b1`，其中首审基线 `3729d78e..0d8f55b5`（`R1_SHA` = `0d8f55b5`），P2 回归补测提交 `0d8f55b5..3dbcd9b1`（`FIX1_SHA` = `3dbcd9b1`），外加本审查记录与文档链接提交。
  - 涉及文件：`web/src/crossex/{crossex-form.ts,CrossExAccount.tsx,crossex.css}`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、`docs/crossex.md` 与本审查记录。
- **方案边界**：在 `#/crossex`「当前持仓情况 · 跨所全仓统一账户」面板内新增纯前端只读展示——0%–100% 正向统一账户风险温度计（MMR 强平风险、IMR 满仓风险，保留上方 Gate 原生倒数 `IMR`/`MMR` 文本）与资费明细（资金费率、下次结算与 1Hz 倒计时、正收负付单期预估资费、同窗 `≤ 60_000ms` 净预估及错窗/未选中空腿/过期/结算中降级提示）。未改动 `src/crossex/`、`src/service/`、SQLite、鉴权、执行状态机或外部网络请求。
- **独立只读审查与视觉审查**：
  1. **视觉审查**（只读子代理检查 `1280` / `390` 共 5 张截图）：确认三态配色、SVG 刻度与游标对齐正常；指出 3 处可优化点（未选中空腿两列重复 `切至 OKX 查看`、「禁开仓保护」文案易与正数风险混淆、390px 持仓表缺少横向滑动提示），均已在 `0d8f55b5` 提交前修复并重验截图对应断言。
  2. **独立只读 R2 审查**（新开只读子代理，隔离作者上下文，审查 `origin/main..0d8f55b5`）：结论 **0 P0、0 P1、1 P2、0 P3**。P2 为回归测试缺口，已在 `3dbcd9b1` 补齐（无生产代码改动，无需额外复审生产逻辑）。

## 发现与处置

| 级别与编号 | 触发与风险 | 修复与验证 |
| --- | --- | --- |
| P2-1 | `web/test/crossex-form.test.mjs` 与 `web/browser/crossex.test.mjs` 缺少 `summarizeLegFunding` `partial` 降级分支、`60_000` / `60_001` ms 同窗边界、`unknown + openBlocked` 升级，以及浏览器端 `role="meter"` 无障碍读数与表内降级态（如 `结算中`）的显式断言 | 在 `3dbcd9b1` 补齐上述单测与浏览器端断言（含 `aria-valuenow`、`aria-valuetext`、单腿残仓及双腿任一腿 `stale`/`settling`/`missing` 返回 `partial` 且 `netFee: null`，以及浏览器端 `结算中` 仅出现一次且无 `.cx-funding-net`）。`node --test web/test/crossex-form.test.mjs`（20/20）与 `node --test --test-name-pattern="持仓风险温度计" web/browser/crossex.test.mjs`（1/1）通过 |

## 验收结果与未验证项

环境：Windows 原生 Node v24.22.1 / pnpm 11.25.0（未启用 WSL）。

### 1. 已运行检查

- `pnpm check`：通过（首次基线验证；微调后与 `3dbcd9b1` 后均运行 `node scripts/check.mjs` 通过；独立审查另运行 `node scripts/check.mjs --no-incremental` 通过）
- `pnpm build:web`：通过（`0d8f55b5` 微调后重建通过；`3dbcd9b1` 仅改测试文件，复用 `0d8f55b5` 构建结果）
- `node --test web/test/crossex-form.test.mjs`：通过（`3dbcd9b1`，20/20）
- `node --test web/browser/crossex.test.mjs`：首轮全量 13/13 通过；微调后 `--test-name-pattern="持仓"` 3/3 通过；`3dbcd9b1` 后 `--test-name-pattern="持仓风险温度计"` 1/1 通过

### 2. 未验证项与边界说明

- **未实盘验证**：本机仅使用隔离 SQLite 与替身账户/行情验收，未调用真实 Gate CrossEx 线上账户接口；真实持仓下三所资金费率、倒计时与资金占用读数留待发版后核对。
- **Linux 全量回归**：Windows 本地未运行 POSIX / Linux 专项测试与全仓 `pnpm test`，交由发布 SHA 的 GitHub Actions 主线 CI（`ci.yml`）与签名发布工作流（`release.yml`）把关。
- **范围外**：未额外拉取 `fundingIntervalHours`（不折算年化或跨周期累加），未额外请求未选中空腿行情，未接入已结累计资金费接口。
- **服务器部署**：按规则仅完成 GitHub 正式发版，不部署或改动线上服务器。
