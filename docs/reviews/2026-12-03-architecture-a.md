# A 批依赖与发布基线审查

2026-12-03。范围从 `7e639ce` 到本批测试提交，涉及 [依赖图扫描](../../test/architecture-graph.ts)、[基线与回归用例](../../test/architecture.test.ts) 及[重构文档第 7 节](../architecture-refactor.md)。等级 R1，按测试与文档变更自审。上一正式版为 `v0.158.0`。

## 已核实

- 对照具体调用方与目标登记 2 组既有循环内的 14 条边、18 条已知反向运行边。合成用例覆盖同一循环内增加引用、动态回边、自环、从底层导入新业务，以及 Node 擦除类型后仍加载模块的情形。
- 按调用方核对 7 个 Worker、2 个 Python 子脚本和一处由调用方传入 URL 的 Worker。按发布脚本核对各自归属、`localReaders` 的调用点及 `helperOnly` 的作用范围。
- 对照组件打包脚本与安装器，分别记录源码摘要和运行时激活条件。本批只改测试与文档。P0、P1、P2 均为 0。

## 验证

Windows 原生 `node --test test/architecture.test.ts` 通过 5 项，`pnpm check` 与 `pnpm build:web` 通过。重构文档的 68 处本地链接均有对应目标。

Linux 全量分片及安装测试交给发布流程的 Ubuntu CI。实盘交易、服务部署及页面交互均不在本批改动范围。
