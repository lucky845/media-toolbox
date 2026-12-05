//! LibreOffice headless Word↔PDF command（档位：MPL-2.0 原生引擎优先）。
//!
//! 职责边界：只做「路径 → soffice argv → 子进程 → 输出路径」的胶水；
//! 不承诺高保真（复杂排版仍可能丢失，UI 常驻声明）。无 LibreOffice 时返回
//! `LibreOfficeMissing`，前端据此回退到结构化转换（Web 同款）。

mod convert;

#[cfg(test)]
mod tests;

use crate::sidecar;
use convert::convert_office_file;
use media_native::cancel::TaskGuard;
use media_native::process::run_capture_with_cancel;
use media_ports::{ErrorCode, ToolError};
use serde::Serialize;
use std::path::Path;

/// Open the official download page in the system browser on user request.
#[tauri::command]
#[allow(deprecated)] // Reuse the bundled shell plugin for this fixed URL.
pub fn open_libreoffice_download(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;

    app.shell()
        .open("https://www.libreoffice.org/download/", None)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeConvertResult {
    pub output_path: String,
    pub direction: String,
}

/// 用 soffice --headless --convert-to 转换。
///
/// `direction`: 'docx2pdf' | 'pdf2docx'。输出写到同目录，文件名基于输入 stem + taskId，
/// 避免覆盖；LibreOffice 只在独立临时目录内生成输出。
#[tauri::command]
pub async fn office_convert(
    input_path: String,
    direction: String,
    task_id: String,
) -> Result<OfficeConvertResult, ToolError> {
    let guard = TaskGuard::new(&task_id);
    let cancel = guard.token().clone();
    // 先校验方向（纯逻辑），再查二进制：无效参数不应被「组件缺失」掩盖。
    let (filter, ext) = match direction.as_str() {
        "docx2pdf" => ("pdf:writer_pdf_Export", "pdf"),
        "pdf2docx" => ("docx:MS Word 2007 XML", "docx"),
        other => return Err(ToolError::invalid(format!("不支持的转换方向: {other}"))),
    };

    let soffice = sidecar::libreoffice_path()
        .ok_or_else(|| ToolError::new(ErrorCode::LibreOfficeMissing, &[]))?;

    // 临时目录由阻塞任务持有，直到子进程退出和发布完成。
    let output = tokio::task::spawn_blocking(move || {
        convert_office_file(Path::new(&input_path), filter, ext, &task_id, |argv| {
            run_capture_with_cancel(&soffice, argv, &cancel)
        })
    })
    .await
    .map_err(|e| ToolError::internal(format!("任务崩溃: {e}")))??;

    Ok(OfficeConvertResult {
        output_path: output.to_string_lossy().into_owned(),
        direction,
    })
}
