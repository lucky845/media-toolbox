use super::{pdf_probe, pdf_run, probe_with_preview, PdfResult};
use media_core::pdf;
use media_ports::{Limits, ToolError};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let name = format!(
            "media-pdf-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let path = std::env::temp_dir().join(name);
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn fixture(&self) -> PathBuf {
        let path = self.0.join("源文件.pdf");
        std::fs::write(
            &path,
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../tests/fixtures/sample.pdf"
            )),
        )
        .unwrap();
        path
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn invoke(request: Value) -> Result<PdfResult, ToolError> {
    pdf_run(serde_json::from_value(request).unwrap()).await
}

#[tokio::test]
async fn probe_and_extract_pages_use_camel_case_contract() {
    let dir = TestDir::new();
    let path = dir.fixture();
    assert_eq!(
        pdf_probe(path.to_str().unwrap().into())
            .await
            .unwrap()
            .pages,
        3
    );
    std::fs::write(dir.0.join("extracted.pdf"), b"existing").unwrap();
    let out = invoke(json!({
        "kind": "pdf.extract", "inputPath": path, "taskId": "pdf-test-extract",
        "what": "pages", "pages": {"ranges": [{"from": 2, "toInclusive": 2}],
            "oddOnly": false, "evenOnly": false}
    }))
    .await
    .unwrap();
    let data = std::fs::read(&out.outputs[0].path).unwrap();
    assert_eq!(pdf::probe_pdf(&data).unwrap().pages, 1);
    assert_eq!(
        std::fs::read(dir.0.join("extracted.pdf")).unwrap(),
        b"existing"
    );
    let contract = serde_json::to_value(&out).unwrap();
    assert_eq!(contract["outputName"], "extracted-1.pdf");
    assert_eq!(contract["outputs"][0]["bytes"], data.len());
    assert!(contract.get("text").is_none());
}

#[test]
fn preview_response_contains_original_pdf_and_metadata() {
    let dir = TestDir::new();
    let pdf = std::fs::read(dir.fixture()).unwrap();
    let response = probe_with_preview(pdf.clone()).unwrap();
    let end = response.len() - 4;
    let meta_len = u32::from_le_bytes(response[end..].try_into().unwrap()) as usize;
    let start = end - meta_len;
    assert_eq!(response[..start], pdf);
    let meta: Value = serde_json::from_slice(&response[start..end]).unwrap();
    assert_eq!(meta["pages"], 3);
    assert_eq!(meta["bytes"], pdf.len());
}

#[tokio::test]
async fn split_preserves_all_outputs_and_merge_follows_input_order() {
    let dir = TestDir::new();
    let path = dir.fixture();
    let out = invoke(json!({
        "kind": "pdf.split", "inputPath": path, "taskId": "pdf-test-split",
        "ranges": [{"from": 1, "toInclusive": 1}, {"from": 2, "toInclusive": 3}]
    }))
    .await
    .unwrap();
    let parts = out.outputs;
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0].name, "part-1.pdf");
    assert_eq!(parts[1].name, "part-2.pdf");
    let inputs: Vec<_> = parts.iter().rev().map(|part| &part.path).collect();
    let merged = invoke(json!({
        "kind": "pdf.merge", "inputPaths": inputs, "taskId": "pdf-test-merge"
    }))
    .await
    .unwrap();
    let actual = std::fs::read(&merged.outputs[0].path).unwrap();
    let expected_inputs: Vec<_> = inputs.iter().map(|p| std::fs::read(p).unwrap()).collect();
    assert_eq!(
        actual,
        pdf::pdf_merge(&expected_inputs, &Limits::DESKTOP).unwrap()
    );
}

#[tokio::test]
async fn reorder_and_password_operations_write_standalone_outputs() {
    let dir = TestDir::new();
    let source = dir.fixture();

    let reordered = invoke(json!({
        "kind": "pdf.reorder", "inputPath": source, "order": [2, 1, 3],
        "taskId": "pdf-test-reorder"
    }))
    .await
    .unwrap();
    assert_eq!(reordered.output_name, "reordered.pdf");
    let reordered_bytes = std::fs::read(&reordered.outputs[0].path).unwrap();
    assert_eq!(pdf::probe_pdf(&reordered_bytes).unwrap().pages, 3);

    let encrypted = invoke(json!({
        "kind": "pdf.encrypt", "inputPath": source, "password": "native-test-pass",
        "taskId": "pdf-test-encrypt"
    }))
    .await
    .unwrap();
    assert_eq!(encrypted.output_name, "encrypted.pdf");
    let encrypted_bytes = std::fs::read(&encrypted.outputs[0].path).unwrap();
    assert!(pdf::probe_pdf(&encrypted_bytes).unwrap().encrypted);

    let decrypted = invoke(json!({
        "kind": "pdf.decrypt", "inputPath": encrypted.outputs[0].path,
        "password": "native-test-pass", "taskId": "pdf-test-decrypt"
    }))
    .await
    .unwrap();
    assert_eq!(decrypted.output_name, "decrypted.pdf");
    let decrypted_bytes = std::fs::read(&decrypted.outputs[0].path).unwrap();
    let metadata = pdf::probe_pdf(&decrypted_bytes).unwrap();
    assert!(!metadata.encrypted);
    assert_eq!(metadata.pages, 3);
}

#[tokio::test]
async fn merge_validates_count_before_file_access() {
    let err = invoke(json!({
        "kind": "pdf.merge", "inputPaths": ["missing.pdf"], "taskId": "pdf-test-invalid"
    }))
    .await
    .unwrap_err();
    assert_eq!(err.code, media_ports::ErrorCode::InvalidParams);
}
