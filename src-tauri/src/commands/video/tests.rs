use super::output::publish_video_output;
use super::probe::{video_probe, VideoProbeArgs};
use super::transcode::{select_encoder, select_webm_audio, WebmAudioEncoder};
use crate::sidecar;
use media_core::video::args::{build_transcode_args, RateMode, TranscodeParams};
use media_ports::{ErrorCode, ToolError};

#[test]
fn test_publish_video_output_failure_and_cancel_leave_no_partial_file() {
    let dir = std::env::temp_dir().join(format!("mt-video-stage-failure-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let output = dir.join("converted.mp4");
    for error in [
        ToolError::new(ErrorCode::EncodeFailed, &[]),
        ToolError::cancelled(),
    ] {
        let code = error.code;
        let result = publish_video_output(&output, |staged| {
            assert_eq!(staged.extension(), output.extension());
            std::fs::write(staged, b"partial").unwrap();
            assert!(!output.exists());
            Err(error)
        });
        assert_eq!(result.unwrap_err().code, code);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    }
    std::fs::remove_dir(&dir).unwrap();
}

#[test]
fn test_publish_video_output_only_replaces_existing_output_on_success() {
    let dir = std::env::temp_dir().join(format!("mt-video-stage-success-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let output = dir.join("converted.webm");
    std::fs::write(&output, b"original").unwrap();
    let result = publish_video_output(&output, |staged| {
        std::fs::write(staged, b"partial").unwrap();
        Err(ToolError::cancelled())
    });
    assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
    assert_eq!(std::fs::read(&output).unwrap(), b"original");
    publish_video_output(&output, |staged| {
        std::fs::write(staged, b"finished").unwrap();
        assert_eq!(std::fs::read(&output).unwrap(), b"original");
        Ok(())
    })
    .unwrap();
    assert_eq!(std::fs::read(&output).unwrap(), b"finished");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    std::fs::remove_file(&output).unwrap();
    std::fs::remove_dir(&dir).unwrap();
}

#[test]
fn select_encoder_lgpl_prefers_hardware() {
    let mut side = sidecar::SidecarProbe::default();
    side.encoders.push("h264_videotoolbox".into());
    assert_eq!(
        select_encoder(&side, "mp4").unwrap().as_deref(),
        Some("h264_videotoolbox")
    );
}

#[test]
fn select_encoder_lgpl_no_h264_errors() {
    let side = sidecar::SidecarProbe::default();
    assert!(select_encoder(&side, "mp4").is_err());
}

#[test]
fn select_encoder_webm_uses_vp9() {
    let mut side = sidecar::SidecarProbe::default();
    side.encoders.push("libvpx-vp9".into());
    assert_eq!(
        select_encoder(&side, "webm").unwrap().as_deref(),
        Some("libvpx-vp9")
    );
}

#[test]
fn select_webm_audio_uses_available_encoder_in_preference_order() {
    let mut side = sidecar::SidecarProbe::default();
    assert_eq!(
        select_webm_audio(&side).unwrap_err().code,
        ErrorCode::CodecUnsupported
    );
    side.encoders.push("opus".into());
    assert_eq!(
        select_webm_audio(&side).unwrap(),
        WebmAudioEncoder::NativeOpus
    );
    side.encoders.push("libvorbis".into());
    assert_eq!(
        select_webm_audio(&side).unwrap(),
        WebmAudioEncoder::LibVorbis
    );
    side.encoders.push("libopus".into());
    assert_eq!(select_webm_audio(&side).unwrap(), WebmAudioEncoder::LibOpus);
}

#[test]
fn webm_transcode_preserves_audio_with_available_sidecar_encoders() {
    use std::process::Command;

    let (Some(ffmpeg), Some(ffprobe)) = (
        sidecar::binary_path("ffmpeg"),
        sidecar::binary_path("ffprobe"),
    ) else {
        eprintln!("Skipping: FFmpeg and ffprobe are required");
        return;
    };
    let side = sidecar::probe();
    let Ok(video_encoder) = select_encoder(&side, "webm") else {
        eprintln!("Skipping: FFmpeg has no VP9 encoder");
        return;
    };
    if select_webm_audio(&side).is_err() {
        eprintln!("Skipping: FFmpeg has no WebM audio encoder");
        return;
    }
    let fixture =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/sample.mp4");
    let dst = std::env::temp_dir().join(format!("mt-webm-audio-{}.webm", std::process::id()));

    // Exercise every compatible encoder this exact FFmpeg build advertises.
    // This covers BtbN libopus/libvorbis builds and macOS native Opus fallback.
    for (encoder, expected) in [
        (WebmAudioEncoder::LibOpus, "opus"),
        (WebmAudioEncoder::LibVorbis, "vorbis"),
        (WebmAudioEncoder::NativeOpus, "opus"),
    ] {
        if !side.encoders.iter().any(|e| e == encoder.as_str()) {
            continue;
        }
        let params = TranscodeParams {
            rate_mode: RateMode::Bitrate,
            hardware_encoder: video_encoder.clone(),
            audio_encoder: Some(encoder.as_str().into()),
            container: "webm".into(),
            ..TranscodeParams::default_h264()
        };
        let argv =
            build_transcode_args(&params, &fixture.to_string_lossy(), &dst.to_string_lossy())
                .unwrap();
        let render = Command::new(&ffmpeg).args(argv).output().unwrap();
        let probe = Command::new(&ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
            ])
            .arg(&dst)
            .output()
            .unwrap();
        let _ = std::fs::remove_file(&dst);

        assert!(
            render.status.success(),
            "{encoder:?}: {}",
            String::from_utf8_lossy(&render.stderr)
        );
        assert!(
            probe.status.success(),
            "{}",
            String::from_utf8_lossy(&probe.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&probe.stdout).trim(), expected);
    }
}

/// 用本机 ffprobe（PATH 兜底）真实探测 fixture；无 ffprobe 自动跳过。
#[test]
fn video_probe_reads_fixture_metadata() {
    if sidecar::binary_path("ffprobe").is_none() {
        eprintln!("跳过：PATH 中没有 ffprobe");
        return;
    }
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap();
    let fixture = root.join("tests/fixtures/sample.mp4");
    if !fixture.exists() {
        return;
    }
    let r = video_probe(VideoProbeArgs {
        input_path: fixture.to_string_lossy().into_owned(),
    });
    assert!(r.is_ok(), "{:?}", r.err());
    let p = r.unwrap();
    assert_eq!(p.width, 320);
    assert_eq!(p.height, 240);
    assert!(p.duration_sec > 0.9 && p.duration_sec < 1.1);
    assert!(p.has_audio);
}
