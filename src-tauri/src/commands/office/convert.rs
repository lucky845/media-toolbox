//! 准备独立的 LibreOffice 配置和临时目录，完成后发布输出。

use media_ports::{ErrorCode, ToolError};
use std::fs::File;
use std::path::{Path, PathBuf};

pub(super) fn convert_office_file(
    src: &Path,
    filter: &str,
    ext: &str,
    task_id: &str,
    run: impl FnOnce(&[String]) -> Result<(), ToolError>,
) -> Result<PathBuf, ToolError> {
    if task_id.is_empty()
        || !task_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err(ToolError::invalid("无效的任务 ID"));
    }
    let src = std::path::absolute(src).map_err(|e| ToolError::io(e.to_string()))?;
    let stem = src
        .file_stem()
        .ok_or_else(|| ToolError::invalid("输入文件名无效"))?
        .to_string_lossy();
    let dir = src
        .parent()
        .ok_or_else(|| ToolError::invalid("输入路径无效"))?;
    let final_out = dir.join(format!("{stem}-converted-{task_id}.{ext}"));

    let stage = tempfile::Builder::new()
        .prefix("mt-lo-")
        .tempdir()
        .map_err(|e| ToolError::io(format!("创建转换临时目录失败: {}", e.kind())))?;
    // 独立 profile 避免抢占用户已运行的 LibreOffice 实例；file URL 处理空格和非 ASCII 路径。
    let profile = tauri::Url::from_directory_path(stage.path().join("profile"))
        .map_err(|()| ToolError::io("LibreOffice 临时配置路径无效"))?;
    let argv = vec![
        format!("-env:UserInstallation={profile}"),
        "--headless".into(),
        "--norestore".into(),
        "--invisible".into(),
        "--nodefault".into(),
        "--convert-to".into(),
        filter.into(),
        "--outdir".into(),
        stage.path().to_string_lossy().into_owned(),
        src.to_string_lossy().into_owned(),
    ];
    run(&argv)?;

    let produced = stage.path().join(format!("{stem}.{ext}"));
    let mut input = File::open(produced).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ToolError::new(
                ErrorCode::EncodeFailed,
                &[("detail", "LibreOffice 未生成输出文件")],
            )
        } else {
            ToolError::io(format!("读取转换输出失败: {}", e.kind()))
        }
    })?;

    // 系统临时目录可能在不同卷：先将完整内容复制到目标目录的临时文件，
    // 再以不覆盖的操作发布，避免覆盖普通文件、符号链接或并发任务刚写入的结果。
    let mut pending = tempfile::NamedTempFile::new_in(dir)
        .map_err(|e| ToolError::io(format!("创建输出临时文件失败: {}", e.kind())))?;
    std::io::copy(&mut input, pending.as_file_mut())
        .map_err(|e| ToolError::io(format!("复制转换输出失败: {}", e.kind())))?;
    pending.persist_noclobber(&final_out).map_err(|e| {
        if e.error.kind() == std::io::ErrorKind::AlreadyExists {
            ToolError::io("输出文件已存在，未覆盖")
        } else {
            ToolError::io(format!("发布转换输出失败: {}", e.error.kind()))
        }
    })?;
    Ok(final_out)
}
