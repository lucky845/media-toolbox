# 体积与流量预算

> v0.2.10 本地生产构建共 6.04 MiB。离线首装耗时、页面内存采样及复现命令见 [性能基准](benchmarks.md)。
> 所有数字标注 **[实测]** / **[推算]** / **[待测]**；待测项在 Phase 1/2 的 CI 里落地成闸门。

---

## 1. 站点体积预算（对 1 GB 上限）

| 产物 | 原始 | gzip | brotli | 来源 | 何时下载 |
|---|---|---|---|---|---|
| 外壳 JS（React 19 + ReactDOM + router + zustand） | 约 190 KB | 约 62 KB | 约 52 KB **[推算]** | Vite build | 首屏 |
| 应用代码（features/state/components 拆包） | 约 220 KB | 约 70 KB | 约 58 KB **[推算]** | Vite build | 首屏 + 按路由懒加载 |
| CSS | 约 45 KB | 约 9 KB | 约 7 KB **[推算]** | Vite build | 首屏 |
| `index.html` + manifest + 图标 | 约 30 KB | 约 12 KB | — **[推算]** | 手写 | 首屏 |
| **`core_image_bg.wasm`**（JPEG/PNG/WebP/GIF/BMP/TIFF/QOI/ICO） | **1,184 KiB** | **420 KiB** | **327 KiB** | `crates/wasm --features image`，启用 QOI/ICO | 图片 Worker 与 SW 预缓存 |
| **`core_doc_bg.wasm`**（lopdf 结构操作） | **1,874 KiB** | **736 KiB** | **567 KiB** | `crates/wasm --features doc,video,office` | PDF Worker 与 SW 预缓存 |
| `pdf.js`（`pdf.min.mjs` + `pdf.worker.min.mjs`） | **1.748 MB [实测]**（474+1272 KB） | **516 KB [实测]**（137+380 KB） | **424 KB [实测]**（113+311 KB） | `pdfjs-dist 6.5.438` | 进入 PDF 渲染时（主线程动态 import） |
| pdf.js 标准字体 10 个 `.pfb`（`standard_fonts/`） | 196 KiB | 176 KiB | 166 KiB | `pdfjs-dist/standard_fonts`，构建期拷入 `dist/pdfjs/` | 渲染未嵌入标准字体的 PDF 时；SW 全量预缓存 |
| DOCX 解析 Worker（含 `mammoth`） | **约 301 KB** | **约 88 KB** | — | mammoth 1.13.0 | 执行 DOCX 结构化转换时启动，可由离线预缓存提供 |
| WebCodecs 转码链（`mp4box` + `mp4-muxer` + `webm-muxer`） | 266 KiB | 63 KiB | 53 KiB | `videoBackend` 分包 | 选择视频与 SW 预缓存 |

`dist` 共 6.04 MiB。首屏 React 与应用 JS 约 109 KiB gzip。实际传输量取决于服务器压缩与缓存。WASM 体积由构建脚本记录。[WASM 体积报告](wasm-size.json)

---

## 2. 首访与离线预缓存

首屏载入 HTML、JS、CSS 和图标。各工具在使用时启动自己的模块或 Worker。支持 Service Worker 的环境会在后台预缓存入口、工具分包、WASM、PDF.js 与标准字体，预缓存流量需与首屏流量一并考虑。当前在线版不分发 `ffmpeg.wasm`。

---

## 3. 流量预算（对 100 GB/月的软限）

### 3.1 回访成本

Pages 全站 `Cache-Control: max-age=600`（10 分钟）**[实测]**。仅使用 HTTP 缓存时，10 分钟后的回访需要重新验证或下载资源。Service Worker 优先从当前版本的缓存加载入口和静态资源。

| 场景 | 无 SW | 有 SW |
|---|---|---|
| 10 分钟后回访、只用图片功能 | 重新验证 + 命中 304 或重下 ≈ 0.1–1.2 MB | 已缓存的同版本入口和静态资源无需重下，浏览器单独检查 Service Worker 更新 |
| 首次联网访问并完成预缓存后断网 | 不可用 | 应用与预缓存工具可继续使用 |
| 安装新版本 | 依 HTTP 缓存而定 | SHA-256 匹配时复用旧缓存，只下载变化或缺失的资源 |

月度流量还取决于缓存启用率、用户是否完成首次安装，以及每次发布变化的资源量。当前版本未测线上压缩传输与用户分布。

---

## 4. CI 体积闸门（`scripts/checks/check-budget.mjs` 的阈值）

| 项 | 阈值 | 超了怎么办 |
|---|---|---|
| `dist` 总体积（不含可选 ffmpeg） | ≤ 20 MB | fail |
| `dist` 总体积（含可选 ffmpeg） | ≤ 60 MB | fail |
| 首屏关键路径（`index.html` + 入口 chunk + 入口 CSS） | ≤ 300 KB br | fail |
| `core-image.wasm` | ≤ 1.6 MB br | warn（fail 线 2.2 MB） |
| `core-doc.wasm` | ≤ 0.7 MB br | warn |
| 任一 JS chunk | ≤ 400 KB br | warn |
| 字体子集 | ≤ 1.5 MB woff2 | fail（说明子集化没生效） |
| 可选 ffmpeg core 是否被**预取** | 必须为「否」 | fail（检查 HTML 与 SW 预缓存清单里不含它） |

阈值都留了余量：闸门的目标是**发现「有人不小心 import 了整个包」**，不是卡死正常迭代。

### 4.1 部署超时预算（10 分钟）

| 阶段 | 冷缓存 | 热缓存 |
|---|---|---|
| `npm ci` | 约 45 s | 约 15 s |
| `cargo build --release --target wasm32` ×2（image / doc） | 约 210 s | 约 40 s |
| `wasm-bindgen` ×2 + `wasm-opt -Oz` ×2 | 约 50 s | 约 30 s |
| `vite build` + 字体子集化 | 约 40 s | 约 25 s |
| `upload-pages-artifact` + `deploy-pages` | 约 60 s | 约 40 s |
| **合计** | **约 6.7 min** | **约 2.5 min** |

冷缓存 6.7 min 距离 10 min 只有 3 分钟余量，所以：
- 必须用 `Swatinem/rust-cache`（或 `actions/cache` 缓存 `~/.cargo` + `target/`），把冷启动变成一次性；
- **禁止**在部署工作流里做任何「现场编译 native 二进制」的操作（FFmpeg/LibreOffice 只在 `release-desktop.yml` 里，且用预编译下载 + 校验和）；
- 若将来 wasm feature 增多导致超时，则改用「wasm 产物单独 job 构建 + artifact 传递」，把并行度提上去。

---

## 5. 桌面安装包

macOS 安装包携带构建期编译的 FFmpeg 与 ffprobe；Windows 与 Linux 使用 BtbN 静态 LGPL sidecar。LibreOffice 由用户按需安装。每个平台的实际安装包大小以桌面工作流的核验日志为准。[发布清单](CI.md#2-发布清单)
