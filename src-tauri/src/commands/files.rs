//! 桌面文件预览和另存为的 Tauri 调用入口。

use media_native::{read_limited, write_atomic};
use media_ports::ToolError;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use std::io::{ErrorKind, Write};
use std::path::{Component, Path};
use tauri::ipc::{InvokeBody, Request};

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

/// 通过 Tauri 二进制 IPC 接收 WebView 渲染的结果，并原子写入用户选择的位置。
#[tauri::command]
pub async fn write_output_file(request: Request<'_>) -> Result<(), ToolError> {
    let encoded_path = header(&request, "x-output-path")?;
    let (path, data) = output_payload(encoded_path, request.body())?;
    tokio::task::spawn_blocking(move || write_atomic(path, &data))
        .await
        .map_err(|e| ToolError::internal(format!("保存输出失败: {e}")))?
}

#[tauri::command]
pub async fn write_output_in_directory(request: Request<'_>) -> Result<String, ToolError> {
    let (directory, data) = output_payload(header(&request, "x-output-path")?, request.body())?;
    let name = percent_decode_str(header(&request, "x-output-name")?)
        .decode_utf8()
        .map_err(|_| ToolError::invalid("输出文件名编码无效"))?
        .into_owned();
    tokio::task::spawn_blocking(move || write_unique(Path::new(&directory), &name, &data))
        .await
        .map_err(|e| ToolError::internal(format!("保存输出失败: {e}")))?
}

fn header<'a>(request: &'a Request<'_>, name: &str) -> Result<&'a str, ToolError> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| ToolError::invalid(format!("缺少输出字段 {name}")))
}

fn write_unique(directory: &Path, name: &str, data: &[u8]) -> Result<String, ToolError> {
    let path = Path::new(name);
    let mut components = path.components();
    if name.contains(['/', '\\', ':', '\0'])
        || name.ends_with(['.', ' '])
        || !matches!(components.next(), Some(Component::Normal(_)))
        || components.next().is_some()
    {
        return Err(ToolError::invalid("输出文件名无效"));
    }
    if !directory.is_absolute() {
        return Err(ToolError::invalid("输出目录必须是绝对路径"));
    }
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(name);
    let extension = path.extension().and_then(|value| value.to_str());
    let mut pending = tempfile::NamedTempFile::new_in(directory)
        .map_err(|error| ToolError::io(format!("创建输出临时文件失败: {}", error.kind())))?;
    pending
        .write_all(data)
        .and_then(|()| pending.as_file().sync_all())
        .map_err(|error| ToolError::io(format!("写入输出失败: {}", error.kind())))?;
    for suffix in 0..=9999 {
        let candidate = match (suffix, extension) {
            (0, _) => name.to_owned(),
            (_, Some(extension)) => format!("{stem}-{suffix}.{extension}"),
            (_, None) => format!("{stem}-{suffix}"),
        };
        match pending.persist_noclobber(directory.join(&candidate)) {
            Ok(_) => return Ok(candidate),
            Err(error) if error.error.kind() == ErrorKind::AlreadyExists => pending = error.file,
            Err(error) => {
                return Err(ToolError::io(format!(
                    "发布输出失败: {}",
                    error.error.kind()
                )))
            }
        }
    }
    Err(ToolError::io("同名文件过多，无法生成唯一文件名"))
}

fn output_payload(encoded_path: &str, body: &InvokeBody) -> Result<(String, Vec<u8>), ToolError> {
    let path = percent_decode_str(encoded_path)
        .decode_utf8()
        .map_err(|_| ToolError::invalid("输出路径编码无效"))?;
    if path.is_empty() {
        return Err(ToolError::invalid("缺少输出路径"));
    }
    let data = match body {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Tauri's postMessage fallback serializes a Uint8Array as a JSON array.
        InvokeBody::Json(value) => {
            Vec::<u8>::deserialize(value).map_err(|_| ToolError::invalid("输出文件数据无效"))?
        }
    };
    Ok((path.into_owned(), data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use media_ports::ErrorCode;
    use serde_json::json;

    #[test]
    fn accepts_raw_and_fallback_output_with_a_unicode_path() {
        let path = "C%3A%5C%E8%BE%93%E5%87%BA%5C%E9%95%BF%E5%9B%BE%20%23%25.png";
        for body in [
            InvokeBody::Raw(vec![0, 128, 255]),
            InvokeBody::Json(json!([0, 128, 255])),
        ] {
            let (decoded, data) = output_payload(path, &body).unwrap();
            assert_eq!(decoded, r"C:\输出\长图 #%.png");
            assert_eq!(data, [0, 128, 255]);
        }
    }

    #[test]
    fn rejects_invalid_paths_and_non_byte_fallback_payloads() {
        let bytes = InvokeBody::Raw(vec![1]);
        for path in ["", "%FF"] {
            assert_eq!(
                output_payload(path, &bytes).unwrap_err().code,
                ErrorCode::InvalidParams
            );
        }
        let invalid = InvokeBody::Json(json!([256]));
        assert_eq!(
            output_payload("file.png", &invalid).unwrap_err().code,
            ErrorCode::InvalidParams
        );
    }

    #[test]
    fn directory_output_keeps_existing_files_and_accepts_unicode_names() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        std::fs::write(path.join("图片.png"), b"existing").unwrap();
        assert_eq!(
            write_unique(path, "图片.png", b"first").unwrap(),
            "图片-1.png"
        );
        assert_eq!(
            write_unique(path, "图片.png", b"second").unwrap(),
            "图片-2.png"
        );
        assert_eq!(std::fs::read(path.join("图片.png")).unwrap(), b"existing");
        assert_eq!(std::fs::read(path.join("图片-1.png")).unwrap(), b"first");
        assert_eq!(std::fs::read(path.join("图片-2.png")).unwrap(), b"second");
        assert_eq!(std::fs::read_dir(path).unwrap().count(), 3);
    }

    #[test]
    fn directory_output_rejects_non_leaf_names() {
        let directory = tempfile::tempdir().unwrap();
        for name in [
            "",
            "..",
            "../output.png",
            "sub\\output.png",
            "C:output.png",
            "output.png.",
        ] {
            assert_eq!(
                write_unique(directory.path(), name, &[1]).unwrap_err().code,
                ErrorCode::InvalidParams,
            );
        }
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
    }
}
