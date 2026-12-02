# 归档：阶段性记录

这里的文件是项目**起草与各阶段验收时的快照**，保留用于追溯决策由来。

**它们不随代码更新，内容可能与当前实现不一致。** 日常开发、排障与发版请以
[`../PLAN.md`](../PLAN.md) 列出的生效文档为准。

| 文件 | 记录了什么 |
|---|---|
| `PHASE1-REPORT.md` | 双端跑通图片压缩（Rust 核心 + wasm + Tauri 壳） |
| `PHASE2-CHECKLIST.md` | 部署链路与上线核对清单 |
| `PHASE3-PLAN.md` | Web 图片全量、批量队列、进度与取消的设计 |
| `PHASE3-REPORT.md` | 上述工作的完成记录 |
| `PHASE4-REPORT.md` | PDF 结构操作与保真度声明 |
| `PHASE5-REPORT.md` | 视频纵切、FFmpeg sidecar 与 Office 转换 |

需要恢复某份文件到 `docs/` 下时，用 `git log --follow` 查看它的完整历史。
