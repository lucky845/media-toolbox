//! 视频命令。FFmpeg 参数来自 `media-core`，进程执行由 `media-native` 提供。

mod output;
pub(crate) mod probe;
pub(crate) mod transcode;

#[cfg(test)]
mod tests;

use crate::sidecar;
use media_core::video::args::{build_extract_audio_args, build_extract_frame_args};
use media_native::process::run_capture;
use media_ports::{ErrorCode, ToolError};
use output::publish_video_output;

/// 抽封面帧（供未来的封面帧功能；先提供 command 骨架，参数来自 core 纯函数）。
#[tauri::command]
pub fn video_extract_frame(
    input_path: String,
    output_path: String,
    at_sec: Option<f64>,
) -> Result<String, ToolError> {
    let ffmpeg = sidecar::binary_path("ffmpeg")
        .ok_or_else(|| ToolError::new(ErrorCode::BinaryMissing, &[("name", "ffmpeg")]))?;
    publish_video_output(std::path::Path::new(&output_path), |staged| {
        let argv = build_extract_frame_args(&input_path, &staged.to_string_lossy(), at_sec);
        run_capture(&ffmpeg, &argv)?;
        Ok(())
    })?;
    Ok(output_path)
}

/// 抽音频（直接复制音轨，不重编码）。
#[tauri::command]
pub fn video_extract_audio(input_path: String, output_path: String) -> Result<String, ToolError> {
    let ffmpeg = sidecar::binary_path("ffmpeg")
        .ok_or_else(|| ToolError::new(ErrorCode::BinaryMissing, &[("name", "ffmpeg")]))?;
    publish_video_output(std::path::Path::new(&output_path), |staged| {
        let argv = build_extract_audio_args(&input_path, &staged.to_string_lossy());
        run_capture(&ffmpeg, &argv)?;
        Ok(())
    })?;
    Ok(output_path)
}
