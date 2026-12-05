//! 桌面文件预览和另存为的 Tauri 调用入口。

use media_native::{read_limited, write_atomic};
use media_ports::ToolError;

/// 只传输可完整读取且不超过预算的图片。
#[tauri::command]
pub async fn read_output_preview(path: String) -> Result<tauri::ipc::Response, ToolError> {
    const MAX_PREVIEW: u64 = 8 * 1024 * 1024; // 8 MB
    tokio::task::spawn_blocking(move || {
        read_limited(path, MAX_PREVIEW).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| ToolError::internal(format!("图片预览读取失败: {e}")))?
}

/// 写输出文件（用于「另存为」）。数据量小（用户主动保存单个结果）。
#[tauri::command]
pub fn write_output_file(path: String, data: Vec<u8>) -> Result<(), ToolError> {
    write_atomic(&path, &data)
}
