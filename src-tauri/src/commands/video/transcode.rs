//! 编码器选择、转码执行与进度事件。

use super::output::publish_video_output;
use super::probe::{video_probe, VideoProbeArgs};
use crate::sidecar;
use media_core::video::args::{build_transcode_args, RateMode, TranscodeParams};
use media_native::cancel::TaskGuard;
use media_native::process::run_with_progress;
use media_ports::{ErrorCode, Progress, ToolError};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoTranscodeArgs {
    pub input_path: String,
    /// 与 Web VideoTranscodeParams 同形状（容器决定编码）
    pub container: String,
    pub bitrate_mbps: f64,
    /// 尺寸缩放百分比（10–100；按探测到的宽高等比缩放，偶数化）
    pub scale_percent: u32,
    pub fps: Option<u8>,
    pub keep_audio: bool,
    pub task_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoTranscodeResult {
    pub output_path: String,
    pub out_format: String,
    pub input_bytes: u64,
    pub output_bytes: u64,
    pub out_width: u32,
    pub out_height: u32,
    pub duration_sec: f64,
}

/// 按档位 L 选择 H.264 编码器：优先系统硬件编码，没有则 libvpx VP9（webm），否则报错。
pub(super) fn select_encoder(
    side: &sidecar::SidecarProbe,
    container: &str,
) -> Result<Option<String>, ToolError> {
    if container == "webm" {
        if side.encoders.iter().any(|e| e == "libvpx-vp9") {
            return Ok(Some("libvpx-vp9".into()));
        }
        return Err(ToolError::new(
            ErrorCode::CodecUnsupported,
            &[("codec", "VP9")],
        ));
    }
    // MP4：档位 L 不含 libx264，必须有硬件编码器。
    let order = [
        "h264_videotoolbox",
        "h264_nvenc",
        "h264_qsv",
        "h264_amf",
        "h264_vaapi",
    ];
    for hw in order {
        if side.encoders.iter().any(|e| e == hw) {
            return Ok(Some(hw.into()));
        }
    }
    // 若用户装了带 libx264 的构建，也可用（GPL 风险在 sidecar 探测时已标红提示）。
    if side.encoders.iter().any(|e| e == "libx264") {
        return Ok(Some("libx264".into()));
    }
    Err(
        ToolError::new(ErrorCode::CodecUnsupported, &[("codec", "H.264")])
            .with_detail("档位 L 构建无 libx264 且未检测到系统硬件编码器"),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WebmAudioEncoder {
    LibOpus,
    LibVorbis,
    NativeOpus,
}

impl WebmAudioEncoder {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::LibOpus => "libopus",
            Self::LibVorbis => "libvorbis",
            Self::NativeOpus => "opus",
        }
    }
}

/// Select a codec the packaged FFmpeg actually advertises, preferring standard WebM audio.
pub(super) fn select_webm_audio(
    side: &sidecar::SidecarProbe,
) -> Result<WebmAudioEncoder, ToolError> {
    if side.encoders.iter().any(|e| e == "libopus") {
        return Ok(WebmAudioEncoder::LibOpus);
    }
    if side.encoders.iter().any(|e| e == "libvorbis") {
        return Ok(WebmAudioEncoder::LibVorbis);
    }
    // FFmpeg's native Opus encoder is experimental in n7.1, but WebM-compatible.
    if side.encoders.iter().any(|e| e == "opus") {
        return Ok(WebmAudioEncoder::NativeOpus);
    }
    Err(ToolError::new(
        ErrorCode::CodecUnsupported,
        &[("codec", "Opus/Vorbis")],
    ))
}

/// FFmpeg 转码：进度走 task://progress，取消走 TaskCancel + 进程树 kill。
#[tauri::command]
pub async fn video_transcode(
    app: AppHandle,
    args: VideoTranscodeArgs,
) -> Result<VideoTranscodeResult, ToolError> {
    let guard = TaskGuard::new(&args.task_id);
    let cancel = guard.token().clone();

    let ffmpeg = sidecar::binary_path("ffmpeg")
        .ok_or_else(|| ToolError::new(ErrorCode::BinaryMissing, &[("name", "ffmpeg")]))?;
    let side = sidecar::probe();

    // 输入元数据（用 ffprobe 拿时长，进度换算需要）
    let probe = video_probe(VideoProbeArgs {
        input_path: args.input_path.clone(),
    })?;

    let hardware = select_encoder(&side, &args.container)?;
    let container = if args.container == "webm" {
        "webm"
    } else {
        "mp4"
    };
    let bitrate_kbps = (args.bitrate_mbps * 1000.0).round() as u32;
    // 按探测宽高 × scalePercent 等比缩放并偶数化（偶数化对 H.264 必要）。
    let scale = args.scale_percent.clamp(10, 100) as f64 / 100.0;
    let (width, height) = if scale >= 1.0 {
        (None, None)
    } else {
        let w = ((probe.width as f64 * scale) / 2.0).round() as u32 * 2;
        let h = ((probe.height as f64 * scale) / 2.0).round() as u32 * 2;
        (Some(w.max(2)), Some(h.max(2)))
    };
    let keep_audio = args.keep_audio && probe.has_audio;
    let audio_encoder = if keep_audio && container == "webm" {
        Some(select_webm_audio(&side)?.as_str().to_string())
    } else {
        None
    };
    let params = TranscodeParams {
        rate_mode: RateMode::Bitrate,
        crf: 23,
        bitrate_kbps,
        width,
        height,
        fps: args.fps,
        audio_bitrate_kbps: keep_audio.then_some(128),
        audio_encoder,
        hardware_encoder: hardware,
        container: container.into(),
    };
    params.validate()?;

    // 输出路径：同目录 + taskId 命名（避免覆盖）。
    let src = std::path::Path::new(&args.input_path);
    let input_bytes = std::fs::metadata(src)
        .map_err(|e| ToolError::io(format!("读取输入大小失败: {}", e.kind())))?
        .len();
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "video".into());
    let dir = src.parent().unwrap_or_else(|| std::path::Path::new("."));
    let output = dir.join(format!("{stem}-converted-{}.{}", args.task_id, container));

    let app_for_progress = app.clone();
    let task_id = args.task_id.clone();
    let staged_output = output.clone();
    let ffmpeg_params = params.clone();
    tokio::task::spawn_blocking(move || {
        publish_video_output(&staged_output, |staged| {
            if cancel.is_cancelled() {
                return Err(ToolError::cancelled());
            }
            let argv =
                build_transcode_args(&ffmpeg_params, &args.input_path, &staged.to_string_lossy())?;
            let outcome = run_with_progress(
                &ffmpeg,
                &argv,
                probe.duration_sec,
                &cancel,
                &|p: Progress| {
                    let _ = app_for_progress.emit(
                        "task://progress",
                        serde_json::json!({
                            "taskId": task_id,
                            "done": p.done,
                            "total": p.total,
                            "phase": p.phase.as_str(),
                            "unit": match p.unit {
                                media_ports::progress::Unit::Bytes => "bytes",
                                media_ports::progress::Unit::Pixels => "pixels",
                                media_ports::progress::Unit::Pages => "pages",
                                media_ports::progress::Unit::Frames => "frames",
                                media_ports::progress::Unit::Percent => "percent",
                            },
                        }),
                    );
                },
            )?;
            if outcome.cancelled || cancel.is_cancelled() {
                return Err(ToolError::cancelled());
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| ToolError::internal(format!("任务崩溃: {e}")))??;

    let output_bytes = std::fs::metadata(&output)
        .map_err(|e| ToolError::io(format!("读取输出大小失败: {}", e.kind())))?
        .len();
    Ok(VideoTranscodeResult {
        output_path: output.to_string_lossy().into_owned(),
        out_format: container.into(),
        input_bytes,
        output_bytes,
        out_width: params.width.unwrap_or(probe.width),
        out_height: params.height.unwrap_or(probe.height),
        duration_sec: probe.duration_sec,
    })
}
