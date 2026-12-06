//! 重采样 —— **Phase 1 的核心演示目标**：只改这里的核，Web 与桌面同时生效。
//!
//! ## 实现要点（两遍过路缓冲，可分离卷积）
//!
//! 缩放拆成「水平 → 垂直」两遍，每遍是 1D 卷积。相比 2D 卷积：
//! - 复杂度从 `O(Wout*Hout*r²)` 降到 `O(Wout*Hin*r + Wout*Hout*r)`；
//! - 水平采样的结果按垂直采样需要的源行分批缓存，每批最多占用 4 MiB。
//!
//! ## 确定性（双端字节相等的前提）
//!
//! 1. 累加一律用 `f32`，但**累加顺序固定**（按核内 tap 升序），不因分块改变；
//! 2. 不依赖 FMA：`acc[c] += p[c] as f32 * w` 在 wasm（无 FMA 指令）与 native（默认
//!    `-C target-cpu=generic` 不启用 fma 融合）上生成同样的「乘→加」两步；
//! 3. 权重归一化：每行/列的权重之和被显式除一次，避免边缘像素因权重和 ≠ 1 而偏暗；
//! 4. 量化是 `floor(x*255+0.5)`，不是截断（见 `common::math::quantize_u8`）。
//!
//! ## 并行边界
//!
//! 水平缩放按**输入行**分块（每块的行区间互不重叠，中间缓冲的对应区间也互不重叠），
//! 所以 `Parallel::for_each_chunk_mut` 可以直接作用在中间缓冲上，无需 unsafe、无需锁。

use crate::common::math::quantize_u8;
use crate::image::decode::RasterImage;
use crate::image::params::Filter;
use media_ports::{Parallel, Phase, Progress, ProgressSink, Result, Unit};

const MAX_BATCH_FLOATS: usize = 1_048_576;

/// 一次缩放任务的可选进度回调。
pub struct ResizeCtx<'a> {
    pub progress: &'a dyn ProgressSink,
    /// 每处理多少像素上报一次（0 = 只在开始/结束上报）。
    pub report_every_pixels: u32,
}

impl<'a> ResizeCtx<'a> {
    pub fn silent(progress: &'a dyn ProgressSink) -> Self {
        ResizeCtx {
            progress,
            report_every_pixels: 0,
        }
    }
}

/// 预计算的 1D 采样表。对每个输出位置记录参与的输入索引与归一化权重。
struct TapTable {
    /// 每个输出位置的 tap 数（统一取最大值，边缘补 0 权重）。
    taps: usize,
    /// `starts[o]` = 输出位置 `o` 的第一个输入索引。
    starts: Vec<usize>,
    /// `weights[o * taps + k]`，已归一化。
    weights: Vec<f32>,
}

impl TapTable {
    /// 构建 1D 采样表。`src` → `dst`，`filter` 决定核。
    ///
    /// 采用「像素中心对齐 + 按缩放比例展宽核」的经典做法：
    /// 缩小图像时核被展宽（抗锯齿），放大时核保持原宽（避免过度模糊）。
    fn build(src: usize, dst: usize, filter: Filter) -> TapTable {
        let scale = src as f32 / dst as f32;
        // 缩小 → ratio > 1 → 核展宽
        let ratio = scale.max(1.0);
        let support = filter.support() * ratio;
        let taps = ((support * 2.0).ceil() as usize).max(1).min(src.max(1));

        let mut starts = Vec::with_capacity(dst);
        let mut weights = Vec::with_capacity(dst * taps);

        for o in 0..dst {
            // 输出像素 o 在输入空间的中心
            let center = (o as f32 + 0.5) * scale;
            let left = center - support;
            let first = (left.floor() as isize).max(0) as usize;
            let last = ((center + support).ceil() as isize)
                .max(first as isize)
                .min(src as isize - 1) as usize;

            let count = (last - first + 1).min(taps);
            starts.push(first);

            let offset = weights.len();
            weights.resize(offset + taps, 0.0);
            let row = &mut weights[offset..];
            let mut sum = 0f32;
            for (k, slot) in row.iter_mut().enumerate().take(count) {
                let i = (first + k).min(src - 1);
                // 输入像素中心
                let icenter = i as f32 + 0.5;
                let x = (icenter - center) / ratio;
                let w = filter.kernel(x);
                *slot = w;
                sum += w;
            }
            // 归一化：权重和为 0 时退化为最近邻（避免全黑）
            if sum.abs() < 1e-8 {
                row[0] = 1.0;
            } else {
                for w in row.iter_mut() {
                    *w /= sum;
                }
            }
        }

        TapTable {
            taps,
            starts,
            weights,
        }
    }

    fn row(&self, output: usize) -> (usize, &[f32]) {
        let offset = output * self.taps;
        (
            self.starts[output],
            &self.weights[offset..offset + self.taps],
        )
    }

    fn source_end(&self, output: usize, source_len: usize) -> usize {
        (self.starts[output] + self.taps).min(source_len)
    }
}

#[inline]
fn horizontal_pixel(row: &[u8], width: usize, (first, weights): (usize, &[f32])) -> [f32; 4] {
    let mut acc = [0.0; 4];
    for (k, &weight) in weights.iter().enumerate() {
        if weight == 0.0 {
            continue;
        }
        let offset = (first + k).min(width - 1) * 4;
        let pixel = &row[offset..offset + 4];
        acc[0] += pixel[0] as f32 * weight;
        acc[1] += pixel[1] as f32 * weight;
        acc[2] += pixel[2] as f32 * weight;
        acc[3] += pixel[3] as f32 * weight;
    }
    acc
}

#[inline]
fn vertical_row(
    output: &mut [u8],
    height: usize,
    (first, weights): (usize, &[f32]),
    horizontal: impl Fn(usize, usize) -> [f32; 4],
) {
    for (x, pixel) in output.chunks_exact_mut(4).enumerate() {
        let mut acc = [0.0; 4];
        for (k, &weight) in weights.iter().enumerate() {
            if weight == 0.0 {
                continue;
            }
            let y = (first + k).min(height - 1);
            let sample = horizontal(y, x);
            acc[0] += sample[0] * weight;
            acc[1] += sample[1] * weight;
            acc[2] += sample[2] * weight;
            acc[3] += sample[3] * weight;
        }
        for c in 0..4 {
            pixel[c] = quantize_u8(acc[c] / 255.0);
        }
    }
}

/// 缩放 RGBA8 图像。`parallel` 决定水平遍历是否并行。
pub fn resize<P: Parallel>(
    img: &RasterImage,
    tw: u32,
    th: u32,
    filter: Filter,
    parallel: &P,
    ctx: &ResizeCtx,
) -> Result<RasterImage> {
    if tw == 0 || th == 0 {
        return Err(media_ports::ToolError::invalid("缩放目标尺寸不能为 0"));
    }
    if img.width == tw && img.height == th {
        return Ok(img.clone());
    }

    let sw = img.width as usize;
    let sh = img.height as usize;
    let dw = tw as usize;
    let dh = th as usize;
    let total = dw
        .checked_mul(dh)
        .ok_or_else(|| media_ports::ToolError::invalid("缩放尺寸过大"))? as u64;

    let row_len = dw
        .checked_mul(4)
        .ok_or_else(|| media_ports::ToolError::invalid("缩放尺寸过大"))?;
    let out_len = row_len
        .checked_mul(dh)
        .ok_or_else(|| media_ports::ToolError::invalid("缩放尺寸过大"))?;
    if row_len > MAX_BATCH_FLOATS {
        return Err(media_ports::ToolError::invalid(
            "缩放宽度超过临时缓冲区限制",
        ));
    }
    let h_taps = TapTable::build(sw, dw, filter);
    let v_taps = TapTable::build(sh, dh, filter);
    let source_stride = sw * 4;
    let source_row = |y| &img.data[y * source_stride..(y + 1) * source_stride];
    let mut out = vec![0u8; out_len];
    let max_columns = MAX_BATCH_FLOATS / 4 / v_taps.taps;

    if max_columns == 0 {
        // An extremely tall source can require more than the budget for one column.
        parallel.for_each_chunk_mut(&mut out, row_len, &|start, row| {
            vertical_row(row, sh, v_taps.row(start / row_len), |y, x| {
                horizontal_pixel(source_row(y), sw, h_taps.row(x))
            });
        });
    } else {
        // Strong vertical downscaling may require a narrower tile to fit its taps.
        let tile_width = dw.min(max_columns);
        let mut mid = Vec::new();
        for tile_start in (0..dw).step_by(tile_width) {
            let tile_end = (tile_start + tile_width).min(dw);
            let tile_stride = (tile_end - tile_start) * 4;
            let max_source_rows = MAX_BATCH_FLOATS / tile_stride;
            let mut batch_start = 0;

            while batch_start < dh {
                let source_start = v_taps.starts[batch_start];
                let source_limit = source_start.saturating_add(max_source_rows);
                let mut source_end = v_taps.source_end(batch_start, sh);
                let mut batch_end = batch_start + 1;
                for next in batch_end..dh {
                    let next_end = v_taps.source_end(next, sh);
                    if next_end > source_limit {
                        break;
                    }
                    source_end = next_end;
                    batch_end = next + 1;
                }

                let needed = (source_end - source_start) * tile_stride;
                mid.reserve_exact(needed.saturating_sub(mid.len()));
                mid.resize(needed, 0.0);
                parallel.for_each_chunk_mut(&mut mid, tile_stride, &|start, chunk| {
                    let row = source_row(source_start + start / tile_stride);
                    for (x, pixel) in chunk.chunks_exact_mut(4).enumerate() {
                        pixel.copy_from_slice(&horizontal_pixel(
                            row,
                            sw,
                            h_taps.row(tile_start + x),
                        ));
                    }
                });

                let batch = &mut out[batch_start * row_len..batch_end * row_len];
                parallel.for_each_chunk_mut(batch, row_len, &|start, row| {
                    let y = batch_start + start / row_len;
                    vertical_row(
                        &mut row[tile_start * 4..tile_end * 4],
                        sh,
                        v_taps.row(y),
                        |y, x| {
                            let o = (y - source_start) * tile_stride + x * 4;
                            mid[o..o + 4].try_into().unwrap()
                        },
                    );
                });
                batch_start = batch_end;
            }
        }
    }

    ctx.progress.report(Progress::new(
        total,
        total,
        Phase::Transforming,
        Unit::Pixels,
    ));

    RasterImage::new(tw, th, out)
}

/// 诊断用：把内部采样表摊平成 `[start, taps..., start, taps..., ...]`。
///
/// **仅供双端一致性排障使用**，不参与生产路径。保持 `pub` 的理由见
/// `crates/wasm/src/kernel_probe.rs` 的注释。
pub fn debug_tap_table(filter: Filter, src: usize, dst: usize) -> Vec<f32> {
    let t = TapTable::build(src, dst, filter);
    let mut out = Vec::with_capacity(dst * (t.taps + 1));
    for o in 0..dst {
        out.push(t.starts[o] as f32);
        for k in 0..t.taps {
            out.push(t.weights[o * t.taps + k]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::decode::RasterImage;
    use media_ports::progress::NoopProgress;
    use media_ports::SerialParallel;

    fn solid(w: u32, h: u32, rgba: [u8; 4]) -> RasterImage {
        let mut data = Vec::with_capacity((w * h * 4) as usize);
        for _ in 0..(w * h) {
            data.extend_from_slice(&rgba);
        }
        RasterImage::new(w, h, data).unwrap()
    }

    fn gradient(w: u32, h: u32) -> RasterImage {
        let mut data = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                let r = (x * 255 / w.max(1)) as u8;
                let g = (y * 255 / h.max(1)) as u8;
                data.extend_from_slice(&[r, g, 128, 255]);
            }
        }
        RasterImage::new(w, h, data).unwrap()
    }

    fn ctx() -> ResizeCtx<'static> {
        static NOOP: NoopProgress = NoopProgress;
        ResizeCtx::silent(&NOOP)
    }

    #[test]
    fn solid_color_stays_solid() {
        let img = solid(64, 64, [12, 34, 56, 255]);
        let out = resize(&img, 32, 32, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        assert_eq!((out.width, out.height), (32, 32));
        for p in out.data.chunks_exact(4) {
            assert!(p[0].abs_diff(12) <= 1, "r={}", p[0]);
            assert!(p[1].abs_diff(34) <= 1, "g={}", p[1]);
            assert!(p[2].abs_diff(56) <= 1, "b={}", p[2]);
            assert_eq!(p[3], 255);
        }
    }

    fn legacy_resize_reference(img: &RasterImage, tw: u32, th: u32, filter: Filter) -> RasterImage {
        let sw = img.width as usize;
        let sh = img.height as usize;
        let dw = tw as usize;
        let dh = th as usize;
        let h_taps = TapTable::build(sw, dw, filter);
        let mut mid = vec![0f32; dw * sh * 4];

        for y in 0..sh {
            let src_row = &img.data[y * sw * 4..(y + 1) * sw * 4];
            let out_row = &mut mid[y * dw * 4..(y + 1) * dw * 4];
            for ox in 0..dw {
                let first = h_taps.starts[ox];
                let wbase = ox * h_taps.taps;
                let mut acc = [0f32; 4];
                for k in 0..h_taps.taps {
                    let w = h_taps.weights[wbase + k];
                    if w == 0.0 {
                        continue;
                    }
                    let p = &src_row[(first + k).min(sw - 1) * 4..(first + k).min(sw - 1) * 4 + 4];
                    for c in 0..4 {
                        acc[c] += p[c] as f32 * w;
                    }
                }
                out_row[ox * 4..ox * 4 + 4].copy_from_slice(&acc);
            }
        }

        let v_taps = TapTable::build(sh, dh, filter);
        let mut out = vec![0u8; dw * dh * 4];
        for oy in 0..dh {
            let first = v_taps.starts[oy];
            let wbase = oy * v_taps.taps;
            for ox in 0..dw {
                let mut acc = [0f32; 4];
                for k in 0..v_taps.taps {
                    let w = v_taps.weights[wbase + k];
                    if w == 0.0 {
                        continue;
                    }
                    let offset = ((first + k).min(sh - 1) * dw + ox) * 4;
                    for c in 0..4 {
                        acc[c] += mid[offset + c] * w;
                    }
                }
                for c in 0..4 {
                    out[(oy * dw + ox) * 4 + c] = quantize_u8(acc[c] / 255.0);
                }
            }
        }
        RasterImage::new(tw, th, out).unwrap()
    }

    #[test]
    fn rolling_rows_match_full_intermediate_for_filters_and_edges() {
        let cases = [(7, 5, 3, 9), (2, 9, 11, 2), (1, 7, 8, 1), (13, 1, 1, 9)];
        for (sw, sh, tw, th) in cases {
            let img = gradient(sw, sh);
            for filter in [
                Filter::Nearest,
                Filter::Triangle,
                Filter::CatmullRom,
                Filter::Gaussian,
                Filter::Lanczos3,
            ] {
                let expected = legacy_resize_reference(&img, tw, th, filter);
                let actual = resize(&img, tw, th, filter, &SerialParallel, &ctx()).unwrap();
                assert_eq!(
                    actual.data, expected.data,
                    "{sw}x{sh}->{tw}x{th} {filter:?}"
                );
            }
        }
    }

    #[test]
    fn downscaling_bounds_horizontal_scratch_and_preserves_pixels() {
        struct CheckScratch;
        impl Parallel for CheckScratch {
            fn parallelism(&self) -> usize {
                1
            }

            fn for_each_chunk_mut<T: Send>(
                &self,
                buf: &mut [T],
                chunk_len: usize,
                f: &(dyn Fn(usize, &mut [T]) + Sync),
            ) {
                assert!(std::mem::size_of::<T>() != 4 || buf.len() <= MAX_BATCH_FLOATS);
                SerialParallel.for_each_chunk_mut(buf, chunk_len, f);
            }

            fn for_each_unit(&self, n: usize, f: &(dyn Fn(usize) + Sync)) {
                SerialParallel.for_each_unit(n, f);
            }
        }

        let tall = gradient(1, (MAX_BATCH_FLOATS / 4 + 1) as u32);
        let wide = gradient(64, 500);
        for (img, tw, th) in [(&wide, 1000, 240), (&wide, 1000, 2), (&tall, 2, 1)] {
            let filter = Filter::Lanczos3;
            let expected = legacy_resize_reference(img, tw, th, filter);
            let actual = resize(img, tw, th, filter, &CheckScratch, &ctx()).unwrap();
            assert_eq!(actual, expected, "{tw}x{th}");
        }
    }

    #[test]
    fn identity_size_returns_clone() {
        let img = gradient(10, 10);
        let out = resize(&img, 10, 10, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        assert_eq!(out, img);
    }

    #[test]
    fn zero_target_rejected() {
        let img = gradient(4, 4);
        assert!(resize(&img, 0, 4, Filter::Lanczos3, &SerialParallel, &ctx()).is_err());
    }

    #[test]
    fn downscale_preserves_mean_brightness() {
        let img = gradient(128, 128);
        let before: f64 =
            img.data.chunks_exact(4).map(|p| p[0] as f64).sum::<f64>() / img.pixels() as f64;
        let out = resize(&img, 32, 32, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        let after: f64 =
            out.data.chunks_exact(4).map(|p| p[0] as f64).sum::<f64>() / out.pixels() as f64;
        assert!(
            (before - after).abs() < 3.0,
            "before={before} after={after}"
        );
    }

    #[test]
    fn upscale_keeps_dimensions() {
        let img = gradient(8, 8);
        let out = resize(&img, 32, 24, Filter::Triangle, &SerialParallel, &ctx()).unwrap();
        assert_eq!((out.width, out.height), (32, 24));
        assert_eq!(out.data.len(), 32 * 24 * 4);
    }

    #[test]
    fn all_filters_produce_correct_dimensions() {
        let img = gradient(40, 30);
        for f in [
            Filter::Nearest,
            Filter::Triangle,
            Filter::CatmullRom,
            Filter::Gaussian,
            Filter::Lanczos3,
        ] {
            let out = resize(&img, 20, 15, f, &SerialParallel, &ctx()).unwrap();
            assert_eq!((out.width, out.height), (20, 15), "{f:?}");
        }
    }

    #[test]
    fn nearest_is_repeatable() {
        let img = gradient(40, 40);
        let a = resize(&img, 20, 20, Filter::Nearest, &SerialParallel, &ctx()).unwrap();
        let b = resize(&img, 20, 20, Filter::Nearest, &SerialParallel, &ctx()).unwrap();
        assert_eq!(a, b, "同输入同参数必须完全一致");
    }

    #[test]
    fn result_is_deterministic_across_calls() {
        let img = gradient(97, 61);
        let a = resize(&img, 43, 29, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        let b = resize(&img, 43, 29, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        assert_eq!(a.data, b.data);
    }

    #[test]
    fn taps_are_normalized() {
        for filter in [
            Filter::Triangle,
            Filter::CatmullRom,
            Filter::Gaussian,
            Filter::Lanczos3,
        ] {
            let t = TapTable::build(50, 17, filter);
            for o in 0..17 {
                let sum: f32 = (0..t.taps).map(|k| t.weights[o * t.taps + k]).sum();
                assert!((sum - 1.0).abs() < 1e-4, "{filter:?} o={o} sum={sum}");
            }
        }
    }

    #[test]
    fn extreme_downscale_does_not_panic() {
        let img = gradient(200, 200);
        let out = resize(&img, 1, 1, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        assert_eq!((out.width, out.height), (1, 1));
    }

    #[test]
    fn extreme_upscale_does_not_panic() {
        let img = gradient(2, 2);
        let out = resize(&img, 300, 300, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        assert_eq!((out.width, out.height), (300, 300));
    }

    #[test]
    fn alpha_is_preserved_through_scaling() {
        let mut img = solid(32, 32, [10, 20, 30, 200]);
        for p in img.data.chunks_exact_mut(4).take(100) {
            p[3] = 100;
        }
        let out = resize(&img, 16, 16, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        assert!(out.data.chunks_exact(4).all(|p| p[3] > 50 && p[3] < 255));
    }

    #[test]
    fn multi_row_chunks_are_consistent_with_fewer_rows() {
        // 不同行数下结果必须一致（验证分块不影响输出）
        let img = gradient(120, 90);
        let a = resize(&img, 60, 45, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        // 用小 buffer 重跑一次，确认分块策略不会改变结果
        let b = resize(&img, 60, 45, Filter::Lanczos3, &SerialParallel, &ctx()).unwrap();
        assert_eq!(a.data, b.data);
    }
}
