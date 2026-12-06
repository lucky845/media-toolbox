# CI 与发布

> 工作流配置以 `.github/workflows/` 中的 YAML 为准。本文记录触发条件、验证入口和缓存策略。

---

## 1. 三个工作流

| 文件 | 触发 | 作用 |
|---|---|---|
| `ci.yml` | push / PR（纯文档改动除外） | 构建、版本校验、跨平台浏览器回归与性能基准 |
| `deploy-pages.yml` | push 到 `main`（纯文档改动除外） | 构建并部署 Web 在线版 |
| `release-desktop.yml` | 推送 `v*.*.*` 标签，或在默认分支手动运行 | 共用 [桌面构建矩阵](../.github/workflows/build-desktop.yml)。标签构建上传到 Release 草稿；手动运行核验安装包并预热缓存 |

纯文档改动会被 `ci.yml` 的 `paths-ignore` 跳过，也不在 `deploy-pages.yml` 的站点输入白名单中。
`docs/` 下的 `wasm-size.json`、`benchmark-results.json` 和 `web-benchmark-results.json` 仍会触发 `ci.yml`。

跳过的前提是 main 未配置必需的 required checks；若将来加了分支保护，需要为这些
工作流补一个「总是成功」的占位 job，否则纯文档 PR 会卡在 pending。

CI 将本次运行的核心与 Web 性能样本上传为 `performance-baselines` 工件。比较耗时需使用同样的样例和运行环境，CI 校验任务与输出，不设置毫秒阈值。[性能基准](benchmarks.md)

## 2. 发布清单

1. 同步 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.lock` 与 `CHANGELOG.md`。用 `npm run check:release -- vX.Y.Z` 核对候选标签。
2. 合并到 `main` 后确认常规 CI、跨平台浏览器回归和 Pages 部署。运行默认分支的 `release-desktop.yml`，确认三个目标平台的原生命令测试与安装包检查通过。
3. 对通过验证的同一提交打 annotated tag 并推送。标签触发桌面构建，将安装包上传到 Release 草稿。Pages 由 `main` 部署。
4. 核对草稿资产包含 macOS arm64 的 DMG/应用归档、Windows x64 的 MSI、Linux x64 的 DEB/AppImage，再公开 Release。资产名称采用 `MediaToolbox-<版本>-<平台>-<架构>.<扩展名>`。

### 仓库设置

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
| `check-no-branching.mjs` | `src/features/`、`src/components/`、`src/app/layout/` 禁止 `@tauri-apps/`、`isTauri`、`window.__TAURI__` | 在图片页写 `if (isTauri) invoke(...)` |
| `check-external-domains.mjs` | `dist/**` 里的外链只允许本项目域名与 Release 链接 | 引了 CDN 字体 |
| `check-budget.mjs` | `BUDGET.md` §4 的阈值 | wasm 体积超预算 |
| `check-release.mjs` | Web、桌面、锁文件、更新日志和发布标签版本一致 | 标签版本与 Tauri 版本有出入 |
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
| 桌面 Rust 编译产物 | `Swatinem/rust-cache` 按 runner、target、Rust 工具链与依赖维护 | 复用 `src-tauri/target` 下的依赖编译产物 |
| macOS FFmpeg / ffprobe | target + sidecar 脚本及许可证说明的哈希 | 命中后校验二进制和许可证文件，跳过源码编译 |
| npm 依赖 | lockfile 哈希（`setup-node` 的 `cache: npm`） | 复用已下载的 npm 包 |
| `wasm-bindgen` 二进制 | `wasm-bindgen-<os>-<arch>-<version>` | 命中即秒级；未命中下载预编译包约 45 秒 |

不同发布标签之间无法互读 GitHub Actions 缓存。发版前可在默认分支运行
`gh workflow run release-desktop.yml --ref main`，等三平台验证成功后再推标签。
这次手动运行会检查 DMG、macOS 应用归档、MSI、DEB 和 AppImage，并保存默认分支的缓存。
正式发版读取该缓存。工具链或依赖变更、缓存过期时仍可能重新编译。

**`wasm-bindgen` 用预编译二进制，不用 `cargo install`。** 后者每次从源码编译，
耗时 2–4 分钟；预编译包带官方 sha256，下载后校验再解压。这套逻辑封装在
`.github/actions/setup-wasm-bindgen`，`ci.yml` 与 `deploy-pages.yml` 共用，
版本仍以 `Cargo.lock` 为唯一来源。

**`binaryen` 是显式 devDependency**（`package.json` 里锁定 `123.0.0`），
由 `npm ci` 一并安装并被 npm 缓存覆盖。早期工作流里用 `npm i -D binaryen@^123`
临时安装，每次都会改动 lockfile 并重新下载。

GitHub Actions 标准托管 runner 对公共仓库免费。私有仓库受分钟配额限制。
桌面三平台并行构建，整体耗时由最慢的平台决定。

### 触发分层

| 工作流 | 触发条件 | 说明 |
|---|---|---|
| `ci.yml` | push / PR，忽略纯文档改动 | 质量闸门跟随每次代码提交 |
| `deploy-pages.yml` | 仅产物相关路径变化 | 白名单见工作流 `paths` |
| `release-desktop.yml` | `v*.*.*` 标签或默认分支手动运行 | 标签生成发布草稿，手动运行验证并预热缓存 |

`deploy-pages` 用**白名单**而非忽略清单：站点只由 `src/`、`public/`、构建配置与
`crates/{core,ports,wasm}` 决定，其余改动不该重新部署。

## 6. 常见故障

| 现象 | 原因与处理 |
|---|---|
| 体积闸门失败 | 先看是哪一项超阈值；若确属合理增长，改 `BUDGET.md` 与脚本里的阈值，并在 PR 说明理由 |
| `wasm-bindgen` 版本报错 | 本地装 `cargo install wasm-bindgen-cli --version <Cargo.lock 里的版本>` |
| 本机 wasm 构建报 `can't find crate for std` | 本机 rustc 缺 wasm32 target。用带该 target 的工具链（如 rustup 的 stable）构建 |
| Pages 部署后旧标签页仍显示原版本 | 新版提示出现后先保存结果，再关闭所有工具箱标签页并重新打开 |
