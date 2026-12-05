//! 视频任务共用的临时输出与发布。

use media_ports::ToolError;
use std::path::Path;

/// 仅在 FFmpeg 成功后发布文件。临时目录和输出在同一文件系统，且保留扩展名供 FFmpeg 推断格式。
pub(super) fn publish_video_output(
    output: &Path,
    run: impl FnOnce(&Path) -> Result<(), ToolError>,
) -> Result<(), ToolError> {
    let dir = output
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let filename = output
        .file_name()
        .ok_or_else(|| ToolError::io("无效的视频输出文件名"))?;
    let staging = tempfile::Builder::new()
        .prefix(".media-toolbox-video-")
        .tempdir_in(dir)
        .map_err(|e| ToolError::io(format!("创建视频临时目录失败: {e}")))?;
    let staged = staging.path().join(filename);
    run(&staged)?;
    std::fs::rename(&staged, output)
        .map_err(|e| ToolError::io(format!("发布视频输出失败: {e}")))?;
    Ok(())
}
