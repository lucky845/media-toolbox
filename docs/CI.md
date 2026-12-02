# CI 与发布

> 三个工作流的**事实来源是 `.github/workflows/` 下的 YAML**，本文只记录它们的分工、
> 闸门意图与固定策略，不逐段复述 YAML，避免两处漂移。

---

## 1. 三个工作流

| 文件 | 触发 | 作用 |
|---|---|---|
| `ci.yml` | push / PR（纯文档改动除外） | 静态检查 + 测试 + 构建 + 基准 |
| `deploy-pages.yml` | push 到 `main`（纯文档改动除外） | 构建并部署 Web 在线版 |
| `release-desktop.yml` | 推送 `v*.*.*` tag | 三平台构建安装包并发布 Release |

**文档改动不消耗 CI 分钟**：`ci.yml` 与 `deploy-pages.yml` 都配置了 `paths-ignore`，
只改 `**.md`、`LICENSE`、`.gitignore`、`.editorconfig` 时不会触发。注意 `docs/`
下的 `wasm-size.json` 与 `benchmark-results.json` 是构建产物，**仍会**触发流程。

跳过的前提是 main 未配置必需的 required checks；若将来加了分支保护，需要为这些
工作流补一个「总是成功」的占位 job，否则纯文档 PR 会卡在 pending。

**发布一个版本的做法**：版本号五处同步（`package.json`、`package-lock.json`、
`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.lock`）、补
`CHANGELOG.md`、提交后打 annotated tag 并推送 tag，桌面端由工作流产出安装包。

合并到 `main` 会同时更新在线版，因此**桌面包与网页端应是同一份代码**。

## 2. 一次性设置

以下属于仓库设置，不在代码里：

1. 仓库需为 Public（Pages 与 Release 依赖）。
2. Settings → Pages → Source 选 **GitHub Actions**。
3. 自定义域在 Settings → Pages 配置，DNS 侧解析到 Pages。
   仓库里不放 `CNAME` 文件——用 Actions 工作流发布时 GitHub 会忽略它。

## 3. 静态检查脚本

CI 里跑的闸门，本地可单独执行：

| 脚本 | 检查什么 | 失败示例 |
|---|---|---|
| `check-core-boundary.mjs` | `crates/core/src/**` 禁止 `rayon`、`std::fs`、`std::net`、`std::thread`、`cfg(target_` | 为了「快点」在 core 里 `use rayon::prelude::*` |
| `check-no-branching.mjs` | `src/features/**` 禁止 `@tauri-apps/`、`isTauri`、`window.__TAURI__` | 在图片页写 `if (isTauri) invoke(...)` |
| `check-external-domains.mjs` | `dist/**` 里的外链只允许本项目域名与 Release 链接 | 引了 CDN 字体 |
| `check-budget.mjs` | `BUDGET.md` §4 的阈值 | wasm 体积超预算 |
| `check-notices.mjs` | `THIRD_PARTY_NOTICES.md` 必含 `@ffmpeg/core` 的 GPL 声明与源码地址 | 把可选组件从清单删了 |
| `licenses`（cargo-deny） | Rust 依赖许可证白名单 | 引入 GPL crate |

`check-external-domains.mjs` 的白名单要**显式**列出：宁可误报后补白名单，也不要漏掉一个 CDN。

> 体积闸门的 wasm 阈值以 **Brotli 压缩后**体积衡量，且 image 与 doc 两个包分别设限。
> 用原始字节比较会与 `BUDGET.md` 的 `br` 口径错配。

## 4. 版本固定策略

| 项 | 策略 | 理由 |
|---|---|---|
| `actions/*` | 主版本标签（`@v4`/`@v5`） | 官方维护，主版本内不破坏兼容 |
| `Swatinem/rust-cache` | `@v2` | 事实标准 |
| `tauri-apps/tauri-action` | `@v0` | 官方唯一发布途径，仍为 0.x |
| Node | `22` LTS | CI 用 LTS、本地可更新，是有意不一致 |
| Rust | `stable` | 不在 CI 里钉小版本，避免「本机能编 CI 不能编」 |
| `wasm-bindgen-cli` | 与 crate 依赖**精确同版本** | 版本不匹配会在运行时报 `it looks like the Rust project used to create this wasm file was linked against version X` |
| `binaryen` | npm 锁定精确版本 | `wasm-opt` 输出稳定性影响体积闸门 |

## 5. 缓存与配额

| 缓存 | 键 | 效果 |
|---|---|---|
| Rust 编译产物 | 由 `Swatinem/rust-cache` 按 target 维护 | 显著缩短三平台构建时间 |
| pnpm / npm 依赖 | lockfile 哈希 | 依赖未变时跳过安装 |

GitHub Actions 对公共仓库免费，主要成本是**构建时长**而非金额。三平台 Release
构建约 6–7 分钟，属正常范围。

## 6. 常见故障

| 现象 | 原因与处理 |
|---|---|
| 体积闸门失败 | 先看是哪一项超阈值；若确属合理增长，改 `BUDGET.md` 与脚本里的阈值，并在 PR 说明理由 |
| `wasm-bindgen` 版本报错 | 本地装 `cargo install wasm-bindgen-cli --version <Cargo.lock 里的版本>` |
| 本机 wasm 构建报 `can't find crate for std` | 本机 rustc 缺 wasm32 target。用带该 target 的工具链（如 rustup 的 stable）构建 |
| Pages 部署成功但页面仍旧 | 多为 Service Worker 缓存；刷新或注销 SW 后重试 |

<!-- 触发规则验证：本行仅修改文档 -->
