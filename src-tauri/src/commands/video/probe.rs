//! 使用 ffprobe 查询视频元数据和音轨。

use crate::sidecar;
use media_core::video::args::parse_ffprobe;
use media_native::process::run_capture;
use media_ports::{ErrorCode, ToolError};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoProbeArgs {
    pub input_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoProbeResult {
    pub codec: String,
    pub width: u32,
    pub height: u32,
    pub duration_sec: f64,
    pub format_name: String,
    pub has_audio: bool,
}

/// ffprobe 探测：返回视频元数据（含是否有音轨）。
#[tauri::command]
pub fn video_probe(args: VideoProbeArgs) -> Result<VideoProbeResult, ToolError> {
    let ffprobe = sidecar::binary_path("ffprobe")
        .ok_or_else(|| ToolError::new(ErrorCode::BinaryMissing, &[("name", "ffprobe")]))?;
    let a = vec![
        "-v".into(),
        "error".into(),
        "-show_entries".into(),
        "format=duration,format_name:stream=codec_type,codec_name,width,height:stream_side_data=rotation"
            .into(),
        "-print_format".into(),
        "json".into(),
        args.input_path,
    ];
    let json = run_capture(&ffprobe, &a)?;
    let meta = parse_ffprobe(&json)?;
    // has_audio 用 JSON 解析而非字符串匹配（ffprobe 输出可能无空格）。
    let has_audio = serde_json::from_str::<serde_json::Value>(&json)
        .ok()
        .and_then(|v| {
            v.get("streams").and_then(|s| s.as_array()).map(|arr| {
                arr.iter()
                    .any(|s| s.get("codec_type").and_then(|t| t.as_str()) == Some("audio"))
            })
        })
        .unwrap_or(false);
    Ok(VideoProbeResult {
        codec: meta.codec,
        width: meta.width,
        height: meta.height,
        duration_sec: meta.duration_sec,
        format_name: meta.format_name,
        has_audio,
    })
}
