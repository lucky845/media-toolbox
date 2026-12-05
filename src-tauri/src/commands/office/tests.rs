use super::convert::convert_office_file;
use super::office_convert;
use crate::sidecar;
use media_ports::{ErrorCode, ToolError};

fn fake_conversion(
    input: &std::path::Path,
    task_id: &str,
) -> Result<std::path::PathBuf, ToolError> {
    convert_office_file(input, "pdf:writer_pdf_Export", "pdf", task_id, |argv| {
        let outdir_arg = argv.iter().position(|arg| arg == "--outdir").unwrap();
        let outdir = std::path::Path::new(&argv[outdir_arg + 1]);
        assert_ne!(outdir, input.parent().unwrap());
        assert_eq!(argv.last().unwrap(), input.to_str().unwrap());
        assert!(argv[0].starts_with("-env:UserInstallation=file:"));
        assert!(!outdir.join("sample.pdf").exists());
        std::fs::write(outdir.join("sample.pdf"), b"new PDF").unwrap();
        Ok(())
    })
}

#[test]
fn office_conversion_preserves_existing_sibling_and_publishes_result() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("sample.docx");
    let sibling = dir.path().join("sample.pdf");
    std::fs::write(&input, b"source document").unwrap();
    std::fs::write(&sibling, b"existing PDF").unwrap();

    let output = fake_conversion(&input, "t-test").unwrap();

    assert_eq!(output, dir.path().join("sample-converted-t-test.pdf"));
    assert_eq!(std::fs::read(output).unwrap(), b"new PDF");
    assert_eq!(std::fs::read(sibling).unwrap(), b"existing PDF");
}

#[test]
fn office_conversion_does_not_clobber_existing_final_output() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("sample.docx");
    let output = dir.path().join("sample-converted-t-test.pdf");
    std::fs::write(&input, b"source document").unwrap();
    std::fs::write(&output, b"existing output").unwrap();

    assert!(fake_conversion(&input, "t-test").is_err());
    assert_eq!(std::fs::read(output).unwrap(), b"existing output");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn office_conversion_does_not_accept_stale_output_and_cleans_stage() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("sample.docx");
    let sibling = dir.path().join("sample.pdf");
    std::fs::write(&input, b"source document").unwrap();
    std::fs::write(&sibling, b"existing PDF").unwrap();
    let mut staged = None;

    let result = convert_office_file(&input, "pdf:writer_pdf_Export", "pdf", "t-test", |argv| {
        let outdir_arg = argv.iter().position(|arg| arg == "--outdir").unwrap();
        staged = Some(std::path::PathBuf::from(&argv[outdir_arg + 1]));
        Ok(())
    });

    assert!(result.is_err());
    assert!(!staged.unwrap().exists());
    assert!(!dir.path().join("sample-converted-t-test.pdf").exists());
    assert_eq!(std::fs::read(sibling).unwrap(), b"existing PDF");
}

#[test]
fn invalid_direction_rejected() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let r = rt.block_on(office_convert(
        "in.docx".into(),
        "xlsx2pdf".into(),
        "t-test".into(),
    ));
    assert!(r.is_err());
    let e = r.err().unwrap();
    assert_eq!(e.code, ErrorCode::InvalidParams);
}

#[test]
fn missing_libreoffice_reports_specific_error() {
    // 没有 LibreOffice 的机器上应返回 LibreOfficeMissing（而不是 DecodeFailed/Internal）。
    if sidecar::libreoffice_path().is_some() {
        eprintln!("跳过：本机有 LibreOffice");
        return;
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let r = rt.block_on(office_convert(
        "in.docx".into(),
        "docx2pdf".into(),
        "t-test-lo".into(),
    ));
    assert!(r.is_err());
    assert_eq!(r.err().unwrap().code, ErrorCode::LibreOfficeMissing);
}
