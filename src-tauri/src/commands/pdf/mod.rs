//! PDF 请求、响应及 Tauri 调用入口。

mod operations;

#[cfg(test)]
mod tests;

use super::capabilities::desktop_limits;
use media_core::pdf::{self, PageRange, PageSelector, PdfMeta};
use media_native::cancel::TaskGuard;
use media_native::read_limited;
use media_ports::ToolError;
use operations::run_pdf;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub enum PdfRequest {
    #[serde(rename = "pdf.merge")]
    Merge {
        input_paths: Vec<String>,
        task_id: String,
    },
    #[serde(rename = "pdf.split")]
    Split {
        input_path: String,
        ranges: Vec<PageRange>,
        task_id: String,
    },
    #[serde(rename = "pdf.rotate")]
    Rotate {
        input_path: String,
        pages: PageSelector,
        degrees: i32,
        task_id: String,
    },
    #[serde(rename = "pdf.reorder")]
    Reorder {
        input_path: String,
        order: Vec<u32>,
        task_id: String,
    },
    #[serde(rename = "pdf.encrypt")]
    Encrypt {
        input_path: String,
        password: String,
        task_id: String,
    },
    #[serde(rename = "pdf.decrypt")]
    Decrypt {
        input_path: String,
        password: String,
        task_id: String,
    },
    #[serde(rename = "pdf.extract")]
    Extract {
        input_path: String,
        pages: PageSelector,
        what: ExtractKind,
        task_id: String,
    },
}

impl PdfRequest {
    fn task_id(&self) -> &str {
        match self {
            Self::Merge { task_id, .. }
            | Self::Split { task_id, .. }
            | Self::Rotate { task_id, .. }
            | Self::Reorder { task_id, .. }
            | Self::Encrypt { task_id, .. }
            | Self::Decrypt { task_id, .. }
            | Self::Extract { task_id, .. } => task_id,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExtractKind {
    Text,
    Images,
    Pages,
}

#[derive(Debug, Serialize)]
pub struct PdfOutput {
    name: String,
    path: PathBuf,
    bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfResult {
    output_name: String,
    outputs: Vec<PdfOutput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
}

#[tauri::command]
pub async fn pdf_probe(input_path: String) -> Result<PdfMeta, ToolError> {
    tokio::task::spawn_blocking(move || {
        let input = read_limited(input_path, desktop_limits().max_bytes)?;
        pdf::probe_pdf(&input)
    })
    .await
    .map_err(|e| ToolError::internal(format!("PDF probe task failed: {e}")))?
}

/// Bound the in-memory payload sent to the WebView for PDF.js preview.
#[tauri::command]
pub async fn pdf_read_preview(input_path: String) -> Result<tauri::ipc::Response, ToolError> {
    const MAX_PREVIEW_BYTES: u64 = 64 * 1024 * 1024;
    tokio::task::spawn_blocking(move || {
        read_limited(input_path, MAX_PREVIEW_BYTES).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| ToolError::internal(format!("PDF preview task failed: {e}")))?
}

#[tauri::command]
pub async fn pdf_run(request: PdfRequest) -> Result<PdfResult, ToolError> {
    let guard = TaskGuard::new(request.task_id());
    tokio::task::spawn_blocking(move || run_pdf(request, &desktop_limits(), guard.token()))
        .await
        .map_err(|e| ToolError::internal(format!("PDF operation task failed: {e}")))?
}
