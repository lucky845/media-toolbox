//! 读取 PDF、调用共享核心、写入结果。

use super::{ExtractKind, PdfOutput, PdfRequest, PdfResult};
use media_core::pdf;
use media_native::cancel::TaskCancel;
use media_native::{read_limited, unique_path, write_atomic};
use media_ports::{Limits, ToolError};
use std::path::Path;
use std::sync::Mutex;

fn check_cancel(token: &TaskCancel) -> Result<(), ToolError> {
    if token.is_cancelled() {
        Err(ToolError::cancelled())
    } else {
        Ok(())
    }
}

fn save_outputs(
    input: &Path,
    fallback_name: &str,
    artifacts: Vec<(String, Vec<u8>)>,
    token: &TaskCancel,
) -> Result<PdfResult, ToolError> {
    // Serialize filename selection and writes among PDF operations in this process.
    static PDF_OUTPUT_LOCK: Mutex<()> = Mutex::new(());
    let _lock = PDF_OUTPUT_LOCK
        .lock()
        .map_err(|_| ToolError::internal("PDF output lock poisoned"))?;
    check_cancel(token)?;
    let dir = input.parent().unwrap_or_else(|| Path::new("."));
    let mut outputs: Vec<PdfOutput> = Vec::with_capacity(artifacts.len());
    for (name, data) in artifacts {
        let path = unique_path(dir.join(name));
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        if let Err(err) = write_atomic(&path, &data) {
            for output in &outputs {
                let _ = std::fs::remove_file(&output.path);
            }
            return Err(err);
        }
        outputs.push(PdfOutput {
            name,
            path,
            bytes: data.len() as u64,
        });
    }
    Ok(PdfResult {
        output_name: outputs
            .first()
            .map_or_else(|| fallback_name.into(), |out| out.name.clone()),
        outputs,
        text: None,
    })
}

pub(super) fn run_pdf(
    request: PdfRequest,
    limits: &Limits,
    token: &TaskCancel,
) -> Result<PdfResult, ToolError> {
    let read = |path: &str, max_bytes| {
        check_cancel(token)?;
        let bytes = read_limited(path, max_bytes)?;
        check_cancel(token)?;
        Ok::<_, ToolError>(bytes)
    };
    let (path, name, artifacts) = match request {
        PdfRequest::Merge { input_paths, .. } => {
            pdf::ops::check_merge_count(input_paths.len(), limits)?;
            let mut remaining = limits.max_bytes;
            let mut inputs = Vec::with_capacity(input_paths.len());
            for path in &input_paths {
                let bytes = read(path, remaining)?;
                remaining = remaining.saturating_sub(bytes.len() as u64);
                inputs.push(bytes);
            }
            let bytes = pdf::pdf_merge(&inputs, limits)?;
            (
                input_paths.into_iter().next().unwrap(),
                "merged.pdf",
                vec![("merged.pdf".into(), bytes)],
            )
        }
        PdfRequest::Split {
            input_path, ranges, ..
        } => {
            if ranges.is_empty() {
                return Err(ToolError::invalid("请指定拆分页码范围"));
            }
            let bytes = read(&input_path, limits.max_bytes)?;
            let outputs = pdf::pdf_split(&bytes, &ranges, limits)?
                .into_iter()
                .map(|(name, bytes)| (format!("{name}.pdf"), bytes))
                .collect();
            (input_path, "part-1.pdf", outputs)
        }
        PdfRequest::Rotate {
            input_path,
            pages,
            degrees,
            ..
        } => {
            let bytes = read(&input_path, limits.max_bytes)?;
            let out = pdf::pdf_rotate(&bytes, &pages, degrees, limits)?;
            (input_path, "rotated.pdf", vec![("rotated.pdf".into(), out)])
        }
        PdfRequest::Reorder {
            input_path, order, ..
        } => {
            let bytes = read(&input_path, limits.max_bytes)?;
            let output = pdf::pdf_reorder(&bytes, &order, limits)?;
            (
                input_path,
                "reordered.pdf",
                vec![("reordered.pdf".into(), output)],
            )
        }
        PdfRequest::Encrypt {
            input_path,
            password,
            ..
        } => {
            let bytes = read(&input_path, limits.max_bytes)?;
            let output = pdf::pdf_encrypt(&bytes, &password, limits)?;
            (
                input_path,
                "encrypted.pdf",
                vec![("encrypted.pdf".into(), output)],
            )
        }
        PdfRequest::Decrypt {
            input_path,
            password,
            ..
        } => {
            let bytes = read(&input_path, limits.max_bytes)?;
            let output = pdf::pdf_decrypt(&bytes, &password, limits)?;
            (
                input_path,
                "decrypted.pdf",
                vec![("decrypted.pdf".into(), output)],
            )
        }
        PdfRequest::Extract {
            input_path,
            pages,
            what,
            ..
        } => {
            let bytes = read(&input_path, limits.max_bytes)?;
            match what {
                ExtractKind::Text => {
                    let text = pdf::pdf_extract_text(&bytes, &pages, limits)?;
                    check_cancel(token)?;
                    return Ok(PdfResult {
                        output_name: "extracted.txt".into(),
                        outputs: Vec::new(),
                        text: Some(text),
                    });
                }
                ExtractKind::Pages => {
                    let out = pdf::pdf_extract_pages(&bytes, &pages, limits)?;
                    (
                        input_path,
                        "extracted.pdf",
                        vec![("extracted.pdf".into(), out)],
                    )
                }
                ExtractKind::Images => {
                    // Core returns raw image streams; extension does not promise a standalone image.
                    let outputs = pdf::pdf_extract_images(&bytes, &pages, limits)?
                        .into_iter()
                        .enumerate()
                        .map(|(i, (_, bytes))| (format!("image-{}.bin", i + 1), bytes))
                        .collect();
                    (input_path, "image-1.bin", outputs)
                }
            }
        }
    };
    save_outputs(Path::new(&path), name, artifacts, token)
}
