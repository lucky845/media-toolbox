//! sidecar 探测：ffmpeg/ffprobe 是否存在、版本、configure 行是否含 GPL/nonfree。
//!
//! 这一段是许可证合规的**运行期**防线（`docs/ARCHITECTURE.md` §8）：
//! 如果打包脚本拉错了 FFmpeg 构建（含 `--enable-gpl` 或 `--enable-nonfree`），
//! 应用启动时就会在「关于」里标红，而不是等发布之后才被发现。

mod paths;

pub(crate) use paths::{binary_path, libreoffice_path};

use serde::Serialize;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarProbe {
    pub ffmpeg_ok: bool,
    pub ffmpeg_version: Option<String>,
    pub ffprobe_ok: bool,
    pub libreoffice_ok: bool,
    /// configure 行里是否出现 --enable-gpl / --enable-nonfree（出现即合规风险）
    pub gpl_risk: bool,
    pub decoders: Vec<String>,
    pub encoders: Vec<String>,
    pub hardware_encoder: bool,
}

/// Return encoder names only from FFmpeg's machine-readable columns, not descriptions.
fn parse_encoders(listing: &str) -> Vec<String> {
    const SUPPORTED: &[&str] = &[
        "h264_videotoolbox",
        "h264_nvenc",
        "h264_qsv",
        "h264_amf",
        "h264_vaapi",
        "libx264",
        "libvpx-vp9",
        "libsvtav1",
        "opus",
        "libopus",
        "libvorbis",
    ];
    listing
        .lines()
        .filter_map(|line| {
            let name = line.split_whitespace().nth(1)?;
            SUPPORTED
                .iter()
                .find(|&&supported| name == supported)
                .map(|name| (*name).to_string())
        })
        .collect()
}

pub(crate) fn video_encoders(ffmpeg: &Path) -> Vec<String> {
    Command::new(ffmpeg)
        .args(["-hide_banner", "-encoders"])
        .output()
        .map(|out| parse_encoders(&String::from_utf8_lossy(&out.stdout)))
        .unwrap_or_default()
}

/// 跑 `ffmpeg -hide_banner -version`，解析版本行与 configure 行。
pub fn probe() -> SidecarProbe {
    let mut p = SidecarProbe::default();

    if let Some(ffmpeg) = binary_path("ffmpeg") {
        if let Ok(out) = Command::new(&ffmpeg)
            .args(["-hide_banner", "-version"])
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            p.ffmpeg_ok = out.status.success();
            p.ffmpeg_version = text.lines().next().map(|s| s.trim().to_string());
            p.gpl_risk = text.contains("--enable-gpl") || text.contains("--enable-nonfree");
        }
        // 探测可用编码器（档位 L 据此决定 H.264 走系统硬件编码还是报错引导）。
        p.encoders = video_encoders(&ffmpeg);
        p.hardware_encoder = p.encoders.iter().any(|e| e.starts_with("h264_"));
        // 探测可用解码器（H.264/HEVC/VP9/AV1）。
        if let Ok(out) = Command::new(&ffmpeg)
            .args(["-hide_banner", "-decoders"])
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for name in ["h264", "hevc", "vp9", "av1"] {
                if text.contains(name) {
                    p.decoders.push(name.to_string());
                }
            }
        }
    }

    if let Some(ffprobe) = binary_path("ffprobe") {
        if let Ok(out) = Command::new(&ffprobe)
            .args(["-hide_banner", "-version"])
            .output()
        {
            p.ffprobe_ok = out.status.success();
        }
    }

    p.libreoffice_ok = libreoffice_path().is_some();

    p
}

/// 给前端的精简版（不暴露完整 configure 行，避免泄漏构建环境细节）
pub fn info() -> serde_json::Value {
    let p = probe();
    serde_json::json!({
        "ffmpeg": p.ffmpeg_ok,
        "ffmpegVersion": p.ffmpeg_version,
        "ffprobe": p.ffprobe_ok,
        "libreoffice": p.libreoffice_ok,
        "licenseRisk": p.gpl_risk,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_encoders_matches_encoder_names_not_descriptions() {
        let listing = "Encoders:\n A..X.D opus                 Opus\n \
                       A....D libopus              libopus Opus (codec opus)\n \
                       A....D libvorbis            libvorbis (codec vorbis)\n \
                       A..... other                description mentions libx264\n \
                       V....D libx264rgb           libx264 H.264 RGB";
        assert_eq!(
            parse_encoders(listing),
            vec!["opus", "libopus", "libvorbis"]
        );
    }
}
