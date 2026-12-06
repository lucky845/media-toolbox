# 文档索引

> 本文只回答「遇到什么问题该看哪份文档」。各阶段的过程记录已归档到
> [`archive/`](archive/)，仅作历史参考，不再随代码更新。

---

## 先读哪份

| 想了解 | 看这里 |
|---|---|
| 项目怎么跑、怎么发版 | [../README.md](../README.md) |
| 分层与关键决策（为什么这么写） | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 接口契约（Rust / wasm / Tauri / Worker） | [CONTRACTS.md](CONTRACTS.md) |
| 某项能力在两端支持到什么程度 | [CAPABILITIES.md](CAPABILITIES.md) |
| 浏览器与系统兼容性下限 | [COMPATIBILITY.md](COMPATIBILITY.md) |
| 哪些逻辑放 Rust、哪些放 TS | [OWNERSHIP.md](OWNERSHIP.md) |
| 体积与流量预算、闸门阈值 | [BUDGET.md](BUDGET.md) |
| CI 三个工作流与静态检查 | [CI.md](CI.md) |
| 性能实测数据 | [benchmarks.md](benchmarks.md) |
| 版本变更 | [../CHANGELOG.md](../CHANGELOG.md) |

## 自动生成的文件

以下文件由构建或基准脚本写入，**不要手工编辑**：

| 文件 | 生成者 |
|---|---|
| [`wasm-size.json`](wasm-size.json) | `scripts/build/build-wasm.mjs` |
| [`benchmark-results.json`](benchmark-results.json) | `scripts/verify/benchmark.mjs` |
| [`web-benchmark-results.json`](web-benchmark-results.json) | `scripts/verify/benchmark-web.mjs` |

## 归档

[`archive/`](archive/) 保存项目起草与各阶段的验收记录：

- `PHASE1-REPORT.md` —— 双端跑通图片压缩
- `PHASE2-CHECKLIST.md` —— 部署链路验收
- `PHASE3-PLAN.md` / `PHASE3-REPORT.md` —— Web 图片全量与批量队列
- `PHASE4-REPORT.md` —— PDF 结构操作
- `PHASE5-REPORT.md` —— 视频纵切与 Office 转换

这些文件描述的是当时的实现状态，可能与当前代码不一致。需要追溯某项决策的由来时再翻，
日常开发与排障请以上表的生效文档为准。
