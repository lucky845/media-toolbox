//! 查找安装包和系统中的 FFmpeg、ffprobe 与 LibreOffice。

use std::path::PathBuf;

/// sidecar 二进制的查找目录：优先安装包内的资源目录，其次 PATH。
pub(crate) fn binary_path(name: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    // Tauri 把 externalBin 放在可执行文件同级（macOS 在 .app/Contents/MacOS/）
    let candidates = [
        dir.join(name),
        dir.join(format!("{name}.exe")),
        dir.join(format!("{name}-aarch64-apple-darwin")),
        dir.join(format!("{name}-x86_64-apple-darwin")),
        dir.join(format!("{name}-x86_64-pc-windows-msvc.exe")),
        dir.join(format!("{name}-x86_64-unknown-linux-gnu")),
        dir.join("..").join("Resources").join(name),
    ];
    for cand in candidates {
        if cand.exists() {
            return Some(cand);
        }
    }
    // PATH 兜底（开发期）；Windows 可执行文件带扩展名。
    which(name).or_else(|| which(&format!("{name}.exe")))
}

/// LibreOffice 可执行文件：安装包内优先，其次系统安装/PATH。
pub(crate) fn libreoffice_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let candidates = [
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        "LibreOffice.app/Contents/MacOS/soffice",
    ];
    #[cfg(target_os = "windows")]
    let candidates = [
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        "LibreOffice/program/soffice.exe",
    ];
    #[cfg(all(unix, not(target_os = "macos")))]
    let candidates = ["/usr/bin/soffice", "soffice"];

    for c in candidates {
        let p = PathBuf::from(c);
        if p.exists() {
            return Some(p);
        }
    }
    which("soffice")
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let cand = dir.join(name);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}
